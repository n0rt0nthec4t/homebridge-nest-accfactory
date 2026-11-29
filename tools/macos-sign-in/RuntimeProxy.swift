// Google Home Sign-in - challenge process boundary
// Part of homebridge-nest-accfactory
//
// Runs the Catalyst reflection worker from the native macOS command.
//
// Responsibilities:
// - Exchange bounded challenge data over anonymous pipes
// - Keep browser URLs, verifiers, callbacks and credentials in the command
// - Bound worker output and lifetime, and map failures to fixed diagnostics
// Code version 2026.11.29

// Define Apple frameworks
import Foundation

// Define system interfaces
import Darwin

enum RuntimeEngine {
    // Verify native reflection and JavaScriptCore before requesting a challenge.
    static func check() throws {
        guard try invoke("--check") == "OK" else {
            throw SignInFailure("Challenge worker check failed")
        }
    }

    // Read the framework version from the runtime used to answer the challenge.
    static func systemVersion() throws -> String {
        let version = try invoke("--version")
        guard version.isEmpty == false, version.count <= 32,
            version.allSatisfy({ $0.isNumber || $0 == "." })
        else {
            throw SignInFailure("Invalid native system version")
        }
        return version
    }

    // Serialize only scripts and installation IDs after enforcing the script bound.
    static func run(setup: String, challenge: String, deviceId: String, bundleId: String) throws -> String {
        guard setup.utf8.count + challenge.utf8.count <= inputLimit else {
            throw SignInFailure("Challenge input too large")
        }

        let input = try JSONSerialization.data(withJSONObject: [
            "setup": setup, "challenge": challenge, "deviceId": deviceId, "bundleId": bundleId,
        ])
        guard input.count <= inputLimit * 2 else {
            throw SignInFailure("Challenge input too large")
        }
        return try invoke("--run", input: input)
    }

    // Drain output while writing input to avoid pipe deadlock. EOF, output size
    // and a wall-clock deadline bound both success and worker failure paths.
    private static func invoke(_ mode: String, input: Data = Data()) throws -> String {
        let process = Process()
        process.executableURL = resources.deletingLastPathComponent()
            .appendingPathComponent("Worker/SignIn.app/Contents/MacOS/SignIn")
        process.arguments = [mode]

        // Separate input/output pipes allow simultaneous writing and draining.
        let incoming = Pipe()
        let outgoing = Pipe()
        process.standardInput = incoming
        process.standardOutput = outgoing
        process.standardError = FileHandle.nullDevice

        // A failed worker may close stdin early; handle the write failure rather
        // than allowing SIGPIPE to terminate the command.
        signal(SIGPIPE, SIG_IGN)
        try process.run()

        // Bound the whole subprocess, including blocked pipe operations.
        let deadline = DispatchSource.makeTimerSource(queue: .global())
        deadline.schedule(deadline: .now() + 15)
        deadline.setEventHandler {
            if process.isRunning {
                process.terminate()
            }
        }
        deadline.resume()

        defer {
            deadline.cancel()
            try? incoming.fileHandleForWriting.close()
            try? outgoing.fileHandleForReading.close()
            if process.isRunning {
                process.terminate()
            }
        }

        // Close the writer on success and failure so the worker always observes EOF.
        let writer = DispatchGroup()
        writer.enter()
        DispatchQueue.global().async {

            defer {
                try? incoming.fileHandleForWriting.close();
                writer.leave()
            }
            do {
                try incoming.fileHandleForWriting.write(contentsOf: input)
            } catch {
                if process.isRunning {
                    process.terminate()
                }
            }
        }

        // Drain while the writer runs; waiting for process exit first can deadlock
        // when a result fills the operating system's pipe buffer.
        var output = Data()
        while let part = try outgoing.fileHandleForReading.read(upToCount: 65536), part.isEmpty == false {
            guard output.count + part.count <= inputLimit else {
                process.terminate()
                process.waitUntilExit()
                throw SignInFailure("Challenge worker output too large")
            }
            output.append(part)
        }

        process.waitUntilExit()
        writer.wait()
        guard process.terminationReason == .exit, process.terminationStatus == 0,
            let result = String(data: output, encoding: .utf8)
        else {
            throw SignInFailure("Challenge worker failed or timed out")
        }
        return result
    }
}
