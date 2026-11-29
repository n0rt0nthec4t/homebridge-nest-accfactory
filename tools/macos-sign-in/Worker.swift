// Google Home Sign-in - Catalyst challenge worker
// Part of homebridge-nest-accfactory
//
// Provides native framework reflection to the macOS command without starting
// UIKit's application lifecycle or presenting an interface.
//
// Responsibilities:
// - Report local framework readiness and version
// - Validate bounded challenge input received through the parent-owned pipe
// - Execute one challenge off the main thread and return its primitive result
// Code version 2026.11.29

// Define Apple frameworks
import UIKit
import DeviceCheck

// Define system interfaces
import Darwin

@main
struct ChallengeWorker {
    // Only the native command invokes these modes; stdout is the result channel.
    static func main() {
        let mode = CommandLine.arguments.dropFirst()
        guard mode.count == 1, ["--check", "--version", "--run"].contains(mode.first!) else {
            exit(64)
        }

        // Load the same native frameworks before checking or snapshotting metadata.
        _ = UIDevice.current.systemVersion
        _ = DCAppAttestService.shared.isSupported
        guard ProcessInfo.processInfo.isMacCatalystApp, NSClassFromString("UIView") != nil else {
            exit(1)
        }

        if mode.first == "--version" {
            FileHandle.standardOutput.write(Data(UIDevice.current.systemVersion.utf8))
            exit(0)
        }

        // The bridge reports thread state, so checks and live execution must both
        // run off the main thread. dispatchMain keeps the process alive until exit.
        DispatchQueue.global().async {
            do {
                if mode.first == "--check" {
                    try RuntimeEngine.check()
                    FileHandle.standardOutput.write(Data("OK".utf8))
                } else {
                    // Read to EOF in bounded chunks; a pipe read may return only
                    // part of the serialized request. The parent supplies a deadline.
                    var data = Data()
                    while let part = try FileHandle.standardInput.read(upToCount: 65536), part.isEmpty == false {
                        guard data.count + part.count <= inputLimit * 2 else {
                            exit(1)
                        }
                        data.append(part)
                    }

                    // Require the complete private request shape before execution.
                    guard data.count <= inputLimit * 2,
                        let values = try JSONSerialization.jsonObject(with: data) as? [String: String],
                        Set(values.keys) == Set(["setup", "challenge", "deviceId", "bundleId"])
                    else {
                        exit(1)
                    }

                    let result = try RuntimeEngine.run(
                        setup: values["setup"]!, challenge: values["challenge"]!,
                        deviceId: values["deviceId"]!, bundleId: values["bundleId"]!)
                    guard result.utf8.count <= inputLimit else {
                        exit(1)
                    }
                    FileHandle.standardOutput.write(Data(result.utf8))
                }
                exit(0)
            } catch {
                exit(1)
            }
        }
        dispatchMain()
    }
}
