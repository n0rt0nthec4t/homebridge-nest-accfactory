// Google Home Sign-in - command-line authentication
// Part of homebridge-nest-accfactory
//
// Owns one sign-in attempt, its system browser session and Terminal output.
//
// Responsibilities:
// - Validate command arguments and require interactive credential output
// - Prepare enrollment through the bounded Catalyst worker
// - Match the browser callback to its attempt and exchange it for a credential
// - Release session resources after completion, cancellation or timeout
// Code version 2026.11.29

// Define Apple frameworks
import AppKit
import AuthenticationServices

// Define system interfaces
import Darwin

@main
struct SignInCommand {
    // Validate command-line use before starting any framework or enrollment work.
    @MainActor static func main() {
        guard CommandLine.arguments.dropFirst().allSatisfy({ $0 == "--check" }) else {
            FileHandle.standardError.write(Data("Usage: nest-sign-in [--check]\n".utf8))
            exit(64)
        }

        // Credentials are intentional Terminal output; refuse accidental redirection.
        let checking = CommandLine.arguments.contains("--check")
        guard checking || isatty(STDOUT_FILENO) == 1 else {
            FileHandle.standardError.write(Data("Run directly in Terminal; credential output requires a TTY.\n".utf8))
            exit(64)
        }

        // Keep the process out of the Dock while allowing the system browser to
        // request an authentication anchor. No application scene is started.
        let application = NSApplication.shared
        guard application.setActivationPolicy(.accessory) else {
            exit(1)
        }
        application.finishLaunching()

        // Retain the attempt while the main run loop delivers signals and callbacks.
        let client = CommandSession()
        client.run(checking: checking)
        withExtendedLifetime(client) { RunLoop.main.run() }
    }
}

@MainActor
final class CommandSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    // AuthenticationServices requires an anchor. Allocate it on demand without
    // ordering a helper window on screen.
    private lazy var anchor = NSWindow(
        contentRect: .zero, styleMask: [], backing: .buffered, defer: true)
    private var session: ASWebAuthenticationSession?
    private var callback: CheckedContinuation<URL, Error>?
    private var task: Task<Void, Never>?
    private var signals: [DispatchSourceSignal] = []
    private var expiry: Timer?
    private var cancelled = false

    // Own the attempt deadline and signal handlers until the command exits.
    // The local worker check precedes enrollment and never contacts Google.
    func run(checking: Bool) {
        // Deliver process cancellation on the same actor that owns the browser callback.
        for number in [SIGINT, SIGTERM] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in self?.cancel() }
            source.resume()
            signals.append(source)
        }

        // Bound the complete attempt, including time spent in the system browser.
        expiry = Timer.scheduledTimer(withTimeInterval: 900, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.cancel() }
        }

        task = Task {
            do {
                try await Task.detached { try RuntimeEngine.check() }.value
                try Task.checkCancellation()

                if checking {
                    // Probe local presentation support without starting authentication
                    // or loading installation identities.
                    guard NSApp.windows.isEmpty else {
                        throw SignInFailure("Command startup created an unexpected window")
                    }
                    let probe = ASWebAuthenticationSession(
                        url: URL(string: "https://accounts.google.com/")!,
                        callbackURLScheme: "com.example.offline"
                    ) { _, _ in }
                    probe.presentationContextProvider = self
                    guard probe.canStart else {
                        throw SignInFailure("Native authentication session cannot start")
                    }
                    guard NSApp.windows.allSatisfy({ $0.isVisible == false }),
                        NSApp.activationPolicy() == .accessory
                    else {
                        throw SignInFailure("Authentication capability check created visible UI or Dock presence")
                    }
                    finish(
                        "PASS: native macOS command, windowless Catalyst worker and no Dock presence. No Google requests.",
                        code: 0)
                }

                // Read the framework version in Catalyst and the hardware/build facts
                // in macOS so every enrollment field describes this same host.
                let version = try await Task.detached { try RuntimeEngine.systemVersion() }.value
                try Task.checkCancellation()
                let profile = DeviceProfile(
                    name: "Mac", model: Self.systemValue("hw.model"),
                    version: version, build: Self.systemValue("kern.osversion"))
                guard profile.model != "unknown", profile.build != "unknown" else {
                    throw SignInFailure("Unable to read this Mac's device details")
                }

                // Keep advice, callback and verifier on this enrollment instance.
                FileHandle.standardError.write(Data("Preparing Google sign-in…\n".utf8))
                let enrollment = try Enrollment(profile: profile, identityStore: .standard)
                let advice = try await enrollment.advice()
                try Task.checkCancellation()

                let url = try await authenticate(advice.url, scheme: URL(string: enrollment.redirect)!.scheme!)
                try Task.checkCancellation()
                let credential = try await enrollment.exchange(url, advice: advice)
                try Task.checkCancellation()

                // Print only the final credential and installation ID. Intermediate
                // authorization codes, browser URLs and verifiers stay private.
                FileHandle.standardOutput.write(
                    Data(("\nRefresh token:\n" + credential + "\n\nDevice ID:\n" + enrollment.deviceId + "\n").utf8))
                finish("", code: 0)
            } catch {
                let message = cancelled ? "Sign-in cancelled" : (error as? SignInFailure)?.message ?? "Sign-in failed"
                finish(message, code: cancelled ? 130 : 1)
            }
        }
    }

    // Capture the continuation before starting the session. Cancellation and late
    // callbacks consume it at most once; there is no replacement attempt in this process.
    private func authenticate(_ url: URL, scheme: String) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            callback = continuation
            session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] url, error in
                Task { @MainActor in
                    guard let self, let pending = self.callback else { return }
                    self.callback = nil
                    if let url {
                        pending.resume(returning: url)
                    } else {
                        let code = (error as? ASWebAuthenticationSessionError)?.code
                        let message =
                            code == .presentationContextInvalid || code == .presentationContextNotProvided
                            ? "Authentication rejected the unordered presentation anchor"
                            : "Sign-in cancelled or failed"
                        pending.resume(throwing: SignInFailure(message))
                    }
                }
            }
            session?.presentationContextProvider = self
            session?.prefersEphemeralWebBrowserSession = true
            guard session?.canStart == true, session?.start() == true else {
                let pending = callback
                callback = nil
                pending?.resume(throwing: SignInFailure("Unable to start native sign-in with an unordered anchor"))
                return
            }
            FileHandle.standardError.write(Data("Complete Google sign-in in the system window. Ctrl+C cancels.\n".utf8))
        }
    }

    // Supply the deferred anchor without creating a visible helper interface.
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { anchor }

    // Retire the callback before a late browser completion can consume it again.
    // The task reports cancellation after any bounded worker operation returns.
    func cancel() {
        guard cancelled == false else { return }
        cancelled = true
        task?.cancel()
        session?.cancel()
        let pending = callback
        callback = nil
        pending?.resume(throwing: SignInFailure("Sign-in cancelled"))
    }

    // Release attempt-owned timers and signal handlers before exiting.
    // Diagnostics are fixed stage messages, never remote response descriptions.
    private func finish(_ message: String, code: Int32) -> Never {
        expiry?.invalidate()
        signals.forEach { $0.cancel() }
        if message.isEmpty == false {
            FileHandle.standardError.write(Data((message + "\n").utf8))
        }
        exit(code)
    }

    // Read one bounded sysctl string without collecting the user's computer name.
    private static func systemValue(_ key: String) -> String {
        var size = 0
        guard sysctlbyname(key, nil, &size, nil, 0) == 0, size > 0, size <= 256 else { return "unknown" }
        var bytes = [CChar](repeating: 0, count: size)
        guard sysctlbyname(key, &bytes, &size, nil, 0) == 0 else { return "unknown" }
        return String(cString: bytes)
    }
}
