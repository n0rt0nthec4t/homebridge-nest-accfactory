// Google Home Sign-in - JavaScriptCore execution
// Part of homebridge-nest-accfactory
//
// Owns one disposable challenge context and its native metadata interface.
//
// Responsibilities:
// - Preserve JSExport callback ownership and exception propagation
// - Snapshot system metadata through the read-only Objective-C boundary
// - Enforce execution, allocation and result bounds
// - Return primitive results or fixed diagnostics to the worker
// Code version 2026.11.29

// Define Apple frameworks
import Foundation
import JavaScriptCore
import CoreImage
import ObjectiveC

// Define system interfaces
import Darwin

@objc protocol EnvironmentExports: JSExport {
    func br() -> JSValue?
    func setPairID()
}

// Genuine JSExport methods retain JavaScriptCore's callable shape and receiver checks.
@objc(IGDJavaScriptEnv) final class NativeEnvironment: NSObject, EnvironmentExports {
    private let managed: JSManagedValue
    private weak var context: JSContext?

    // Track the JavaScript dispatch function without retaining its whole context.
    init(_ dispatch: JSValue) {
        managed = JSManagedValue(value: dispatch)!
        context = dispatch.context
        super.init()

        // JavaScriptCore tracks this edge without a native-object/JSContext retain cycle.
        context?.virtualMachine.addManagedReference(managed, withOwner: self)
    }

    // Release the VM-managed edge when its native export is no longer reachable.
    deinit {
        context?.virtualMachine.removeManagedReference(managed, withOwner: self)
    }

    // Forward the variable-argument JSExport ABI and preserve thrown guest values.
    func br() -> JSValue? {
        guard let dispatch = managed.value, let context else { return nil }
        let previous = context.exceptionHandler
        var failure: JSValue?
        context.exceptionHandler = { _, error in failure = error }
        let result = dispatch.call(withArguments: JSContext.currentArguments() ?? [])
        context.exceptionHandler = previous

        // Reentrant calls do not automatically propagate a caught JS exception back through JSExport.
        if let failure {
            context.exception = failure
        }
        return result
    }

    // The enrollment ABI includes this no-result hook; identities belong to Enrollment.
    func setPairID() {}
}

// Snapshot class/image identities once, then resolve methods lazily in native table order.
// Exclude application and user paths from the metadata supplied to remote challenge code.
final class RuntimeMetadata {
    private let native: RuntimeMetadataObjC
    var names: [String] { native.names }
    var images: [String] { native.images }

    // Load Core Image before taking a stable snapshot of the system class catalog.
    init() throws {
        _ = CIImage.self
        do {
            native = try RuntimeMetadataObjC.make()
        } catch {
            throw SignInFailure("Runtime catalog unavailable")
        }
    }

    // The Objective-C boundary validates operation names, types and response bounds.
    func query(_ text: String) throws -> String {
        do {
            return try native.query(text)
        } catch {
            throw SignInFailure("Invalid runtime metadata query")
        }
    }
}

enum RuntimeEngine {
    // Exercise the same export and reflection path as enrollment without Google traffic.
    // A background call must observe NSThread.isMainThread as false.
    static func check() throws {
        let result = try run(
            setup: "",
            challenge:
                "(function(env){return function(){return String(env.br(0,1,env.br(0,0,'NSThread'),'isMainThread'));};})",
            deviceId: "offline-device", bundleId: "offline-container")
        guard result == "false" else {
            throw SignInFailure("Sign-in runtime must run on a background thread")
        }
    }

    typealias Timeout = @convention(c) (JSContextRef?, UnsafeMutableRawPointer?) -> Bool
    typealias SetDeadline = @convention(c) (JSContextGroupRef?, Double, Timeout?, UnsafeMutableRawPointer?) -> Void

    // Require JavaScriptCore's execution deadline before accepting a remote script.
    // This non-public JavaScriptCore hook is required by the direct-distribution
    // worker. Fail when unavailable rather than executing unbounded guest code.
    static func installDeadline(_ context: JSContext) throws {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "JSContextGroupSetExecutionTimeLimit") else {
            throw SignInFailure("JavaScript execution deadline unavailable")
        }
        let set = unsafeBitCast(symbol, to: SetDeadline.self)
        set(JSContextGetGroup(context.jsGlobalContextRef), 8, { _, _ in true }, nil)
    }

    // Each call owns its context, reflection cache, allocation budget and native callbacks.
    // The worker invokes this off the main thread with scripts and installation IDs only.
    static func run(setup: String, challenge: String, deviceId: String, bundleId: String) throws -> String {
        guard setup.utf8.count + challenge.utf8.count <= inputLimit else {
            throw SignInFailure("Challenge input too large")
        }

        // Terminate the isolated worker if its process exceeds the memory bound.
        // The parent converts this exit to a fixed failure; no partial result is used.
        let memoryWatch = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        memoryWatch.schedule(deadline: .now(), repeating: .milliseconds(50))
        memoryWatch.setEventHandler {
            var usage = rusage()
            if getrusage(RUSAGE_SELF, &usage) == 0 && usage.ru_maxrss > 384 * 1024 * 1024 {
                kill(getpid(), SIGKILL)
            }
        }
        memoryWatch.resume()
        defer {
            memoryWatch.cancel()
        }

        // Reflection and callback ownership remain local to this execution.
        let metadata = try RuntimeMetadata()
        guard let context = JSContext() else {
            throw SignInFailure("JavaScriptCore unavailable")
        }
        try installDeadline(context)
        var failure: String?
        context.exceptionHandler = { _, _ in }

        // Keep native failures visible to the owner even when guest code
        // catches the JavaScript exception. Remote exception text is discarded.
        let reflection: @convention(block) (String) -> String = { text in
            do {
                return try metadata.query(text)
            } catch {
                failure = "Runtime metadata query failed"
                return "null"
            }
        }
        let gzip: @convention(block) (String) -> String = { text in
            do {
                return try compressed(unbase64(text), gzip: true).base64EncodedString()
            } catch {
                failure = "Challenge compression failed"
                return ""
            }
        }
        let report: @convention(block) (String) -> Void = { code in
            let labels = [
                "UNSUPPORTED_CLASS": "Unsupported runtime class",
                "UNSUPPORTED_SELECTOR": "Unsupported runtime selector",
                "UNSUPPORTED_SYMBOL": "Unsupported runtime symbol",
                "UNSUPPORTED_MEMORY_READ": "Unsupported memory read",
                "UNKNOWN_TYPE_ENCODING": "Unknown type encoding",
            ]
            failure = labels[code] ?? "Challenge bridge failed"
        }

        // Guest code receives only this narrow ABI; remote exceptions are never logged.
        let environment: @convention(block) (JSValue) -> AnyObject = { NativeEnvironment($0) }
        context.setObject(reflection, forKeyedSubscript: "nativeReflection" as NSString)
        context.setObject(gzip, forKeyedSubscript: "nativeGzip" as NSString)
        context.setObject(report, forKeyedSubscript: "nativeFailure" as NSString)
        context.setObject(environment, forKeyedSubscript: "nativeEnvironment" as NSString)
        context.evaluateScript(
            "globalThis.console=Object.freeze({log(){},warn(){},error(){}});globalThis.WebAssembly=undefined;")
        context.evaluateScript(
            try String(contentsOf: resources.appendingPathComponent("challenge.js"), encoding: .utf8))
        guard let function = context.objectForKeyedSubscript("runChallenge"), function.isUndefined == false else {
            throw SignInFailure("Challenge environment failed")
        }
        context.setObject(nil, forKeyedSubscript: "runChallenge" as NSString)

        // The pinned binding contains app context only; metadata is read live above.
        let binding = try loadAppContext()
        let request: [String: Any] = [
            "setup": setup, "challenge": challenge, "model": binding, "deviceId": deviceId,
            "bundleInstanceId": bundleId, "isMainThread": Thread.isMainThread,
        ]
        let value = function.call(withArguments: [request])
        guard failure == nil, let value, value.isString, let result = value.toString(), result.isEmpty == false,
            result.utf8.count <= inputLimit
        else {
            throw SignInFailure(failure ?? "Challenge execution failed or expired")
        }
        return result
    }
}
