// Google Home Sign-in - offline protocol and runtime checks
// Part of homebridge-nest-accfactory
//
// Uses fabricated identities, callbacks and scripts to exercise protocol bounds,
// runtime reflection and failure handling. Catalyst readiness is checked separately
// in the built worker; these host checks never open authentication or contact Google.

// Define Apple frameworks
import Foundation
import ObjectiveC

@main
struct Checks {
    static func main() {
        do {
            var count = 0
            func check(_ value: Bool, _ label: String) throws {
                guard value else { throw SignInFailure("FAIL: " + label) }
                count += 1
            }
            func rejects(_ label: String, _ body: () throws -> Void) throws {
                do { try body() } catch is SignInFailure {
                    count += 1
                    return
                }
                throw SignInFailure("FAIL: accepted " + label)
            }
            let metadata = try RuntimeMetadata()
            try check(
                metadata.names.contains("NSString") && metadata.images.isEmpty == false, "native class/image catalog")
            try check(
                metadata.images.allSatisfy { $0.hasPrefix("/System/") || $0.hasPrefix("/usr/lib/") },
                "system metadata boundary")
            let raw = try metadata.query("{\"op\":\"class\",\"name\":\"NSString\"}")
            let row = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as! [String: Any]
            let methods = row["methods"] as! [[Any]]
            let signature = methods.first { $0[0] as? String == "length" }?[1] as? String
            let native = String(
                cString: method_getTypeEncoding(
                    class_getInstanceMethod(NSString.self, NSSelectorFromString("length"))!)!)
            try check(signature == native, "metadata uses native type encoding")
            try check(
                try metadata.query("{\"op\":\"class\",\"name\":\"UnknownFixtureClass\"}") == "null",
                "unknown class is absent")
            try rejects("native invocation") { _ = try metadata.query("{\"op\":\"invoke\",\"name\":\"NSString\"}") }
            try rejects("oversized query") { _ = try metadata.query(String(repeating: "x", count: 4097)) }
            try rejects("malformed query") { _ = try metadata.query("[]") }
            try rejects("untyped name") { _ = try metadata.query("{\"op\":\"class\",\"name\":1}") }

            let binding = try loadAppContext()
            try check(
                binding["classes"] == nil && binding["images"] == nil && binding["appInfo"] != nil,
                "no class database bundled")
            let profile = DeviceProfile(
                name: "fixture", model: "fixture-model", version: "fixture-version", build: "fixture-build")
            let enrollment = try Enrollment(profile: profile)
            let body = try enrollment.request(UInt64.max)
            try check(
                body["device_model"] as? String == profile.model && body["system_version"] as? String == profile.version
                    && body["device_name"] as? String == profile.name, "request uses runtime profile")
            let request = try Wire.read(unbase64(body["device_challenge_request"] as! String))
            var outer = Wire()
            outer.bytes(3, request[0].data)
            let fields = try unpack(base64(outer.data))
            try check(
                try fieldText(fields, 3) == profile.model && fieldText(fields, 4) == profile.version
                    && fieldText(fields, 14) == profile.build, "profile also bound in protobuf")
            try check(
                enrollment.userAgent.contains("fixture/fixture-version")
                    && enrollment.userAgent.contains("hw/fixture-model"), "user agent uses the same profile")
            try check(
                body["mediator_client_id"] as? String == enrollment.mediator
                    && body["client_id"] as? String == enrollment.client, "mediator/delegate contract")
            let advice = Enrollment.Advice(
                url: URL(string: "https://accounts.google.com/signin?state=fixture")!, verifier: "fixture-verifier")
            let token = try enrollment.tokenBody(
                URL(string: enrollment.redirect + "?authorization_code=fixture-code&state=fixture")!, advice: advice)
            try check(
                token["client_id"] as? String == enrollment.mediator
                    && token["code_verifier"] as? String == "fixture-verifier",
                "mediator exchange uses matching verifier")
            try rejects("wrong callback state") {
                _ = try enrollment.tokenBody(
                    URL(string: enrollment.redirect + "?code=fixture-code&state=wrong")!, advice: advice)
            }
            try rejects("foreign callback") {
                _ = try enrollment.tokenBody(
                    URL(string: "https://evil.invalid/authCallback?code=fixture-code&state=fixture")!, advice: advice)
            }

            // A protobufjs-generated fixture verifies the whole
            // request, including timings and flag fields, rather than only a round trip.
            let goldenProfile = DeviceProfile(name: "iPhone", model: "iPhone17,3", version: "26.2", build: "23C55")
            let goldenEnrollment = try Enrollment(profile: goldenProfile)
            let goldenBody = try goldenEnrollment.request(UInt64.max)
            let goldenOuter = try Wire.read(unbase64(goldenBody["device_challenge_request"] as! String))
            let goldenInner = try Wire.read(goldenOuter[0].data)
            try check(
                try compressed(goldenInner[0].data, inflate: true)
                    == unbase64(
                        "CCQSCDMuMTEuMTA0GgppUGhvbmUxNywzIgQyNi4yOUPFOH8TChE/QIyAgAhZYTJVMCqpEz9gCGoVY29tLmdvb2dsZS5DaHJvbWVjYXN0cgUyM0M1NYkB//////////8="
                    ), "schema golden request")

            // Protobuf parsing retains all 64 bits and rejects truncated or overflowing input.
            for value in [UInt64(0), 127, 128, UInt64.max, 0xFEDC_BA98_7654_3210] {
                var wire = Wire()
                wire.integer(1, value)
                wire.fixed(2, value)
                let fields = try Wire.read(wire.data)
                try check(fields[0].integer == value && fields[1].integer == value, "64-bit wire identity")
            }
            for bytes in [Data([0]), Data([10, 127]), Data([9, 1]), Data(repeating: 255, count: 11), Data([15])] {
                try rejects("malformed wire") { _ = try Wire.read(bytes) }
            }
            try rejects("decompression expansion") {
                _ = try compressed(compressed(Data(repeating: 0, count: 4097)), inflate: true, limit: 4096)
            }
            try rejects("invalid base64") { _ = try unbase64("@@@") }
            try rejects("unsupported compression") {
                var inner = Wire()
                inner.bytes(1, Data())
                inner.bytes(2, Data([9]))
                var outer = Wire()
                outer.bytes(3, inner.data)
                _ = try unpack(base64(outer.data))
            }

            // Identity persistence contains only installation IDs, never an account credential.
            let suite = "local.nestaccfactory.sign-in.tests." + UUID().uuidString
            guard let preferences = UserDefaults(suiteName: suite) else {
                throw SignInFailure("Test preferences unavailable")
            }
            defer { preferences.removePersistentDomain(forName: suite) }
            let first = try Enrollment(profile: profile, identityStore: preferences)
            let again = try Enrollment(profile: profile, identityStore: preferences)
            try check(first.deviceId == again.deviceId && first.bundleId == again.bundleId, "stable identity pair")
            for damaged in [["invalid", first.bundleId], [first.deviceId], [first.deviceId, first.bundleId, "extra"]] {
                preferences.set(damaged, forKey: Enrollment.installationIdentityKey)
                let repaired = try Enrollment(profile: profile, identityStore: preferences)
                let repeated = try Enrollment(profile: profile, identityStore: preferences)
                try check(
                    repaired.deviceId != first.deviceId && repaired.bundleId != first.bundleId,
                    "replace damaged identity pair")
                try check(
                    repaired.deviceId == repeated.deviceId && repaired.bundleId == repeated.bundleId,
                    "retain repaired pair")
            }

            // Verify the raw padded response fragment and its two 64-bit identity bindings.
            var setup = Wire()
            setup.text(1, "")
            var paddingLengths = Set<Int>()
            for length in 1...96 {
                let text = (0..<length).map { String(UnicodeScalar(33 + $0 % 90)!) }.joined()
                var immediate = Wire()
                immediate.text(2, text)
                immediate.fixed(5, UInt64.max)
                let prepared = try enrollment.prepareAdvice(
                    [
                        "uri": "https://accounts.google.com/signin?state=fixture-state",
                        "code_verifier": "fixture-verifier",
                        "iosguard_challenge": [
                            "device_challenge_setup": try pack(3, setup.data),
                            "device_challenge": try pack(3, immediate.data), "unrelated": 1,
                        ],
                    ], requestId: UInt64.max)
                let url = URLComponents(url: prepared.url, resolvingAgainstBaseURL: false)!
                let raw = url.percentEncodedFragment!
                let encoded = String(raw.dropFirst("igresponse=".count))
                let padding = encoded.reversed().prefix(while: { $0 == "=" }).count
                if paddingLengths.insert(padding).inserted {
                    let envelope = try Wire.read(unbase64(encoded))
                    let container = try Wire.read(envelope[0].data)
                    let payload = try Wire.read(compressed(container[0].data, inflate: true))
                    try check(
                        raw.hasPrefix("igresponse=") && raw.contains("%") == false
                            && url.percentEncodedQuery == "state=fixture-state", "raw fragment encoding")
                    try check(
                        try fieldText(payload, 1) == text && payload.last?.integer == UInt64.max
                            && payload.first(where: { $0.number == 6 })?.integer == UInt64.max,
                        "response identity binding")
                }
                if paddingLengths.count == 3 { break }
            }
            try check(paddingLengths == [0, 1, 2], "all padding lengths")
            for value in [
                "http://accounts.google.com/", "https://accounts.google.com:444/", "https://user@accounts.google.com/",
                "https://accounts.google.com.evil.invalid/",
            ] {
                try check(validGoogle(URLComponents(string: value)!) == false, "Google origin boundary")
            }
            for suffix in [
                "?code=fixture", "?code=a&code=b&state=fixture", "?error=denied&state=fixture", "?state=fixture",
                "?code=a&authorization_code=b&state=fixture", "?code=a&state=fixture#fragment",
            ] {
                try rejects("ambiguous or incomplete callback") {
                    _ = try enrollment.tokenBody(URL(string: enrollment.redirect + suffix)!, advice: advice)
                }
            }
            do {
                _ = try RuntimeEngine.run(
                    setup: "",
                    challenge: "(function(){return function(){throw new Error('fabricated-private-token');};})",
                    deviceId: "fixture", bundleId: "fixture")
                throw SignInFailure("FAIL: accepted guest exception")
            } catch let failure as SignInFailure {
                try check(failure.message == "Challenge execution failed or expired", "guest error redaction")
            }

            for (source, expected) in [
                ("return 'ready';", "ready"),
                ("return String(env.br(0,0,'NSString').wrappedClass);", "NSString"),
                (
                    "const c=env.br(0,0,'NSString');const s=env.br(0,5,'NSSelectorFromString','','length');const m=env.br(0,5,'class_getInstanceMethod','',c,s);return env.br(0,5,'method_getTypeEncoding','',m);",
                    native
                ),
                (
                    "return [typeof nativeReflection,typeof nativeEnvironment,typeof nativeGzip,typeof nativeFailure].join(',');",
                    "undefined,undefined,undefined,undefined"
                ),
                ("return String(Function.prototype.toString.call(env.br).includes('[native code]'));", "true"),
                (
                    "try{env.br.call(1,1);}catch(e){return e.message;}",
                    "self type check failed for Objective-C instance method"
                ),
                (
                    "try{env.br(0,1,1,'intValue',1);}catch(e){return JSON.stringify([e.message,e.name??null,'stack'in e]);}",
                    "[\"intValue: Expected 0 arguments, but have 1.\",null,false]"
                ),
                ("return String(env.br(0,1,env.br(0,0,'NSThread'),'isMainThread'));", String(Thread.isMainThread)),
                (
                    "let hit='';const block=env.br(0,7,[],value=>{hit=value;});env.br(0,1,block,'invoke');return hit;",
                    "invoke"
                ),
                ("return b2a(a2b('AAECA//+/Q=='));", "AAECA//+/Q=="),
                (
                    "const c=env.br(0,0,'NSData');const d=env.br(0,1,c,'dataWithCapacity:',4);const p=env.br(0,1,d,'mutableBytes');env.br(0,3,p,'i',-123);return String(env.br(0,2,p,'i'));",
                    "-123"
                ),
            ] {
                let value = try RuntimeEngine.run(
                    setup: "", challenge: "(function(env){return function(){" + source + "};})",
                    deviceId: "fixture-device", bundleId: "fixture-container")
                try check(value == expected, "native bridge contract")
            }
            try rejects("unsupported class") {
                _ = try RuntimeEngine.run(
                    setup: "",
                    challenge:
                        "(function(env){return function(){try{env.br(0,0,'UnknownFixtureClass');}catch{}return 'invalid';};})",
                    deviceId: "fixture", bundleId: "fixture")
            }
            try rejects("guest secret") {
                _ = try RuntimeEngine.run(
                    setup: "",
                    challenge: "(function(){return function(){throw new Error('fabricated-private-token');};})",
                    deviceId: "fixture", bundleId: "fixture")
            }
            let start = Date()
            try rejects("execution deadline") {
                _ = try RuntimeEngine.run(
                    setup: "", challenge: "while(true){}", deviceId: "fixture", bundleId: "fixture")
            }
            try check(Date().timeIntervalSince(start) < 15, "deadline bounded")
            print("PASS: " + String(count) + " offline native-runtime and protocol checks. No Google requests or UI.")
        } catch {
            print((error as? SignInFailure)?.message ?? "Offline native-runtime check failed")
            exit(1)
        }
    }
}
