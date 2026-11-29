// Google Home Sign-in - enrollment protocol
// Part of homebridge-nest-accfactory
//
// Encodes the Google Home enrollment contract and validates one sign-in attempt.
//
// Responsibilities:
// - Encode and decode the Google iOSGuard protobuf/zlib envelopes
// - Load the pinned application binding and retain installation identities
// - Restrict HTTPS requests to the advice and token endpoints
// - Bind the challenge, browser callback and PKCE verifier to the same attempt
//
// The command owns browser presentation and credential output. This module does
// not persist account credentials or expose remote response bodies.
// Code version 2026.11.29

// Define Apple frameworks
import Foundation
import CryptoKit
import Security

// Define system interfaces
import Darwin
import zlib

// Bound network envelopes and challenge scripts before parsing or execution.
let inputLimit = 2 * 1024 * 1024

// Public device facts supplied by the command and its native framework worker.
struct DeviceProfile: Sendable {
    let name: String
    let model: String
    let version: String
    let build: String
}

// Carries a fixed user-facing error; callers must not supply raw remote errors or credentials.
struct SignInFailure: Error {
    let message: String
    init(_ message: String) {
        self.message = message
    }
}

// The small enrollment schema has only varint, fixed-width and byte fields.
// Keep 64-bit IDs as UInt64 throughout; conversion through Double loses bits.
struct Wire {
    var data = Data()

    // Append one unsigned protobuf varint; callers add field tags separately.
    mutating func varint(_ value: UInt64) {
        var value = value
        while value >= 128 {
            data.append(UInt8(value & 127) | 128)
            value >>= 7
        }
        data.append(UInt8(value))
    }

    // Append a varint field, including its field-number/wire-type tag.
    mutating func integer(_ field: Int, _ value: UInt64) {
        varint(UInt64(field << 3))
        varint(value)
    }

    // Append a little-endian fixed64 field without converting its identifier through floating point.
    mutating func fixed(_ field: Int, _ value: UInt64) {
        varint(UInt64((field << 3) | 1))
        var bytes = value.littleEndian
        withUnsafeBytes(of: &bytes) { data.append(contentsOf: $0) }
    }

    // Encode a protobuf double using its IEEE-754 bits and the fixed64 wire representation.
    mutating func number(_ field: Int, _ value: Double) { fixed(field, value.bitPattern) }

    // Append a length-delimited field for bytes, packed values or a nested message.
    mutating func bytes(_ field: Int, _ value: Data) {
        varint(UInt64((field << 3) | 2))
        varint(UInt64(value.count))
        data.append(value)
    }

    // Encode a UTF-8 string as a length-delimited protobuf field.
    mutating func text(_ field: Int, _ value: String) { bytes(field, Data(value.utf8)) }

    // Decoded field: integer holds varint/fixed-width values; data holds length-delimited bytes.
    struct Field {
        let number: Int
        let wire: Int
        let integer: UInt64
        let data: Data
    }

    // Decode a bounded message into fields, retaining unknown supported field numbers.
    // Reject malformed lengths, integers, tags and unsupported wire types before use.
    static func read(_ data: Data) throws -> [Field] {
        guard data.count <= inputLimit else {
            throw SignInFailure("Envelope too large")
        }
        let bytes = [UInt8](data)
        var offset = 0
        var result: [Field] = []

        // Read at most ten bytes and reject bits that cannot fit in UInt64.
        func varint() throws -> UInt64 {
            var value: UInt64 = 0
            for i in 0..<10 {
                guard offset < bytes.count else {
                    throw SignInFailure("Truncated envelope")
                }
                let byte = bytes[offset]
                offset += 1
                guard i < 9 || byte <= 1 else {
                    throw SignInFailure("Invalid integer")
                }
                value |= UInt64(byte & 127) << (i * 7)
                if byte & 128 == 0 {
                    return value
                }
            }
            throw SignInFailure("Invalid integer")
        }

        // Decode the tag before deciding how many bytes may be consumed.
        while offset < bytes.count {
            let tag = try varint()
            let field = tag >> 3
            let wire = Int(tag & 7)
            guard field > 0, field <= 536_870_911 else {
                throw SignInFailure("Invalid field")
            }
            var value: UInt64 = 0
            var contents = Data()
            switch wire {
            case 0: value = try varint()
            case 1, 5:
                let length = wire == 1 ? 8 : 4
                guard offset + length <= bytes.count else {
                    throw SignInFailure("Truncated field")
                }
                for i in 0..<length { value |= UInt64(bytes[offset + i]) << (i * 8) }
                offset += length
            case 2:
                let count = try varint()
                guard count <= inputLimit, count <= bytes.count - offset else {
                    throw SignInFailure("Invalid length")
                }
                contents = Data(bytes[offset..<(offset + Int(count))])
                offset += Int(count)
            default: throw SignInFailure("Unsupported wire type")
            }

            // Bound object allocation even when a small message contains many tiny fields.
            guard result.count < 1024 else {
                throw SignInFailure("Too many envelope fields")
            }
            result.append(Field(number: Int(field), wire: wire, integer: value, data: contents))
        }
        return result
    }
}

// Compress or inflate bytes with zlib framing, or gzip framing when requested.
// `limit` bounds accumulated output; malformed or expanding inputs fail without returning partial data.
// Window bits select the framing without launching an external compressor.
func compressed(_ data: Data, inflate: Bool = false, gzip: Bool = false, limit: Int = inputLimit) throws -> Data {
    var stream = z_stream()
    let bits: Int32 = gzip ? 31 : 15
    let status =
        inflate
        ? inflateInit2_(&stream, bits, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        : deflateInit2_(
            &stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, bits, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION,
            Int32(MemoryLayout<z_stream>.size))
    guard status == Z_OK else {
        throw SignInFailure("Compression setup failed")
    }

    // Release zlib state after both successful completion and thrown validation errors.
    defer {
        if inflate {
            inflateEnd(&stream)
        } else {
            deflateEnd(&stream)
        }
    }
    var output = Data()
    var chunk = [UInt8](repeating: 0, count: 32768)

    // Keep source/output storage pinned while zlib advances its pointers in chunks.
    try data.withUnsafeBytes { raw in
        stream.next_in = UnsafeMutablePointer(mutating: raw.bindMemory(to: UInt8.self).baseAddress)
        stream.avail_in = uInt(data.count)
        while true {
            let result: Int32 = chunk.withUnsafeMutableBytes { buffer in
                stream.next_out = buffer.bindMemory(to: UInt8.self).baseAddress
                stream.avail_out = uInt(buffer.count)
                return inflate ? zlib.inflate(&stream, Z_NO_FLUSH) : zlib.deflate(&stream, Z_FINISH)
            }
            let count = chunk.count - Int(stream.avail_out)
            guard output.count + count <= limit else {
                throw SignInFailure("Decompression limit exceeded")
            }
            output.append(contentsOf: chunk.prefix(count))
            if result == Z_STREAM_END {
                break
            }
            guard result == Z_OK, count > 0 else {
                throw SignInFailure("Invalid compressed data")
            }
        }
    }
    return output
}

// Encode the URL-safe base64 alphabet while retaining the envelope's padding.
func base64(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
}

// Decode bounded standard or URL-safe base64, restoring omitted padding when needed.
func unbase64(_ text: String) throws -> Data {
    guard text.utf8.count <= inputLimit * 2 else {
        throw SignInFailure("Encoded value too large")
    }
    var value = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    value += String(repeating: "=", count: (4 - value.count % 4) % 4)
    guard let data = Data(base64Encoded: value) else {
        throw SignInFailure("Invalid base64")
    }
    return data
}

// Wrap a protobuf payload in CompressedData and the caller-selected outer field.
// Requests use field 10; completed challenge responses use field 5.
func pack(_ field: Int, _ data: Data) throws -> String {
    var inner = Wire()
    inner.bytes(1, try compressed(data))
    inner.bytes(2, Data([1]))
    var outer = Wire()
    outer.bytes(field, inner.data)
    return base64(outer.data)
}

// Read a setup/challenge envelope, validate its format markers and inflate its payload.
// Both inbound envelope types place CompressedData at field 3.
func unpack(_ text: String) throws -> [Wire.Field] {
    let outer = try Wire.read(unbase64(text))
    guard let inner = outer.last(where: { $0.number == 3 && $0.wire == 2 }) else {
        throw SignInFailure("Missing envelope")
    }
    let fields = try Wire.read(inner.data)
    var formats: [UInt64] = []
    for field in fields where field.number == 2 {
        if field.wire == 0 {
            formats.append(field.integer)
        } else if field.wire == 2 {
            // Formats are the small packed uint32 enum values 1 and 4.
            guard field.data.allSatisfy({ $0 < 128 }) else {
                throw SignInFailure("Invalid compression format")
            }
            formats += field.data.map(UInt64.init)
        }
    }

    // Require the supported zlib marker and reject unknown format values. This
    // decoder does not verify envelope signatures; origin trust comes from HTTPS.
    guard formats.contains(1), formats.allSatisfy({ [1, 4].contains($0) }),
        let bytes = fields.last(where: { $0.number == 1 && $0.wire == 2 })
    else {
        throw SignInFailure("Unsupported envelope")
    }
    return try Wire.read(compressed(bytes.data, inflate: true))
}

// Return the last UTF-8 value for a string field, or an empty string when it is absent.
func fieldText(_ fields: [Wire.Field], _ field: Int) throws -> String {
    guard let value = fields.last(where: { $0.number == field && $0.wire == 2 }) else { return "" }
    guard let text = String(data: value.data, encoding: .utf8) else {
        throw SignInFailure("Invalid text field")
    }
    return text
}

// Resolve resources from the command's sibling directory or the worker/test bundle.
// Runtime class and method metadata are collected separately, not loaded from disk.
#if CLI_HOST
    let resources = Bundle.main.executableURL!.resolvingSymlinksInPath()
        .deletingLastPathComponent().appendingPathComponent("Resources", isDirectory: true)
#else
    let resources = Bundle.main.resourceURL!
#endif

// Verify the complete bundled binding before using its app identity, receipt or ABI offsets.
// The digest detects resource drift; it does not establish Google authorization.
func loadAppContext() throws -> [String: Any] {
    let data = try Data(contentsOf: resources.appendingPathComponent("app-context.json"))
    guard data.count <= 65536,
        SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined()
            == "5eaeb718e37b35df2a5489a62c10ca139260d77e32963cada639c723cd8ea317",
        let context = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
        throw SignInFailure("Invalid app binding")
    }
    return context
}

// Fixed HTTPS destinations, bounded streaming reads and redirect rejection retain
// the same trust boundary during HTTP errors as during successful enrollment.
final class GoogleHTTP: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    // Refuse redirects so a challenge or token request cannot move to another destination.
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }

    // POST JSON to a fixed Google endpoint and return a bounded JSON object.
    // Each call owns an ephemeral session; cookies, cached responses and remote error text are discarded.
    func post(_ endpoint: String, _ body: [String: Any], userAgent: String) async throws -> [String: Any] {
        guard
            ["https://oauthaccountmanager.googleapis.com/v1/authadvice", "https://oauth2.googleapis.com/token"]
                .contains(endpoint),
            let url = URL(string: endpoint)
        else {
            throw SignInFailure("Invalid Google endpoint")
        }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("en-US,en;q=0.9", forHTTPHeaderField: "Accept-Language")

        // Keep attempts independent and retain URLSession's default TLS certificate validation.
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        // Foundation and server errors can include private URLs or response content.
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw SignInFailure("Google rejected the request")
            }

            // Enforce the limit while receiving bytes rather than after an unbounded download.
            var data = Data()
            for try await byte in bytes {
                guard data.count < inputLimit else {
                    throw SignInFailure("Google response too large")
                }
                data.append(byte)
            }
            guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any], result["error"] == nil
            else {
                throw SignInFailure("Google rejected the request")
            }
            return result

        } catch is CancellationError {
            throw SignInFailure("Sign-in cancelled")
        } catch let failure as SignInFailure {
            throw failure
        } catch {
            throw SignInFailure("Google request failed; check your connection and start again")
        }
    }
}

// One attempt owns the pinned app binding, generated installation IDs and HTTP client.
// Advice and callback exchange must stay on this same instance; no credential is persisted.
struct Enrollment {
    let http = GoogleHTTP()
    let profile: DeviceProfile

    // Persist the identifier pair together in the command's preferences domain.
    // Offline checks omit the store and receive disposable installation identities.
    static let installationIdentityKey = "googleHomeInstallationIdentity"
    let deviceId: String
    let bundleId: String

    // The delegated app client selects sign-in; Google's mediator client performs the code exchange.
    let mediator = "936475272427.apps.googleusercontent.com"
    let app: [String: Any]
    let redirect: String
    let client: String
    let userAgent: String

    // Derive the delegated client, callback scheme and user agent from the validated bundled app context.
    init(profile: DeviceProfile, identityStore: UserDefaults? = nil) throws {
        self.profile = profile

        // The supplied app binding selects the SSO contract; runtime metadata stays native.
        let model = try loadAppContext()
        guard let app = model["appInfo"] as? [String: Any], let types = app["CFBundleURLTypes"] as? [[String: Any]],
            let scheme = types.flatMap({ $0["CFBundleURLSchemes"] as? [String] ?? [] }).first(where: {
                $0.hasPrefix("com.google.sso.")
            }),
            let suffix = scheme.split(separator: ".").last, let package = app["CFBundleIdentifier"] as? String,
            let version = app["CFBundleShortVersionString"] as? String
        else {
            throw SignInFailure("Invalid app context")
        }
        self.app = app
        redirect = scheme + ":/authCallback"
        client = String(suffix) + ".apps.googleusercontent.com"
        userAgent =
            package + "/" + version + " iSL/3.4 " + profile.name + "/" + profile.version + " hw/"
            + profile.model.replacingOccurrences(of: ",", with: "_") + " (gzip)"

        // Reuse both identifiers together. Corrupt or incomplete preferences
        // start a new installation rather than mixing identities from two runs.
        if let values = identityStore?.stringArray(forKey: Self.installationIdentityKey), values.count == 2,
            let device = UUID(uuidString: values[0]), let container = UUID(uuidString: values[1])
        {
            deviceId = device.uuidString
            bundleId = container.uuidString
        } else {
            deviceId = UUID().uuidString
            bundleId = UUID().uuidString
            identityStore?.set([deviceId, bundleId], forKey: Self.installationIdentityKey)
        }
    }

    // Build native-session authadvice JSON and its compressed IGRequest envelope.
    // The caller supplies the random fixed64 ID that must also appear in the challenge response.
    func request(_ requestId: UInt64) throws -> [String: Any] {
        // Keep the advertised device/OS profile consistent across the protobuf
        // envelope, HTTP body and user agent.
        var wire = Wire()
        wire.integer(1, 36)
        wire.text(2, app["CFBundleVersion"] as? String ?? "")
        wire.text(3, profile.model)
        wire.text(4, profile.version)
        wire.number(7, 0.000065)
        wire.integer(8, 16_777_228)
        wire.number(11, 0.000075)
        wire.integer(12, 8)
        wire.text(13, app["CFBundleIdentifier"] as? String ?? "")
        wire.text(14, profile.build)
        wire.fixed(17, requestId)
        return [
            "external_browser": true, "report_user_id": true, "system_version": profile.version,
            "app_version": app["CFBundleShortVersionString"] ?? "", "user_id": [],
            "safari_authentication_session": true,
            "request_trigger": "ADD_ACCOUNT", "lib_ver": "3.4", "package_name": app["CFBundleIdentifier"] ?? "",
            "redirect_uri": redirect, "device_name": profile.name, "client_id": client, "mediator_client_id": mediator,
            "device_id": deviceId, "hl": "en-US", "device_model": profile.model,
            "device_challenge_request": try pack(10, wire.data),
        ]
    }

    // Private sign-in URL and server-issued PKCE verifier retained until callback exchange.
    struct Advice {
        let url: URL
        let verifier: String
    }

    // Obtain one Google challenge and prepare its response without opening sign-in.
    // A fresh cryptographic request ID binds this request to the returned igresponse.
    func advice() async throws -> Advice {
        var requestId: UInt64 = 0
        guard SecRandomCopyBytes(kSecRandomDefault, MemoryLayout.size(ofValue: requestId), &requestId) == errSecSuccess
        else {
            throw SignInFailure("Unable to generate request identity")
        }
        let response = try await http.post(
            "https://oauthaccountmanager.googleapis.com/v1/authadvice", request(requestId), userAgent: userAgent)
        return try await Task.detached { try self.prepareAdvice(response, requestId: requestId) }.value
    }

    // Decode the required advice fields and solve the local challenge without
    // regenerating the request ID. Unrelated server metadata may have other types.
    func prepareAdvice(_ response: [String: Any], requestId: UInt64) throws -> Advice {
        guard let challenge = response["iosguard_challenge"] as? [String: Any],
            let setupEnvelope = challenge["device_challenge_setup"] as? String,
            let challengeEnvelope = challenge["device_challenge"] as? String
        else {
            throw SignInFailure("Google response has no supported device challenge")
        }

        // Only Google Accounts may receive the prepared fragment. Keep its URL and
        // PKCE verifier private and together for the later browser callback.
        guard let rawURL = response["uri"] as? String, let decodedURL = rawURL.removingPercentEncoding,
            var url = URLComponents(string: decodedURL), validGoogle(url)
        else {
            throw SignInFailure("Google response has no valid sign-in URL")
        }
        guard let verifier = response["code_verifier"] as? String, verifier.isEmpty == false,
            verifier.utf8.count <= 1024
        else {
            throw SignInFailure("Google response has no valid PKCE verifier")
        }

        // Google may supply executable setup/challenge scripts or an immediate
        // response code. Do not execute incomplete script pairs.
        let setup = try unpack(setupEnvelope)
        let script = try unpack(challengeEnvelope)
        let setupCode = try fieldText(setup, 1)
        let challengeCode = try fieldText(script, 1)
        let result: String
        if setupCode.isEmpty == false && challengeCode.isEmpty == false {
            result = try RuntimeEngine.run(
                setup: setupCode, challenge: challengeCode, deviceId: deviceId, bundleId: bundleId)
        } else {
            result = try fieldText(script, 2)
            guard result.isEmpty == false else {
                throw SignInFailure("Unsupported challenge format")
            }
        }

        // Bind the answer to both the challenge ID and this attempt's request ID.
        // Timing values describe the protocol profile, not measured wall-clock timings.
        var timings = Wire()
        timings.number(1, 0.008)
        timings.number(2, 0.07)
        timings.number(3, 0.005)
        timings.number(4, 0.000001)
        var wire = Wire()
        wire.text(1, result)
        wire.bytes(3, timings.data)
        if let id = script.last(where: { $0.number == 5 && $0.wire == 1 }) { wire.fixed(6, id.integer) }
        wire.fixed(7, requestId)

        // The protocol fragment contains padded URL-safe base64, not a form query.
        // Preserve its '=' padding verbatim; pack() emits only fragment-safe characters.
        url.percentEncodedFragment = "igresponse=" + (try pack(5, wire.data))
        guard let final = url.url else {
            throw SignInFailure("Invalid sign-in URL")
        }
        return Advice(url: final, verifier: verifier)
    }

    // Validate the native callback before constructing the mediator token request.
    // Reuse the original verifier and the required login=code redirect suffix.
    func tokenBody(_ callback: URL, advice: Advice) throws -> [String: Any] {
        let code = try callbackCode(callback, expected: URL(string: redirect)!, advice: advice.url)
        return [
            "client_id": mediator, "code": code, "code_verifier": advice.verifier,
            "redirect_uri": redirect + "?login=code",
            "grant_type": "authorization_code", "scope": "https://www.google.com/accounts/OAuthLogin",
        ]
    }

    // Exchange a validated callback for a bounded, whitespace-free refresh credential.
    // The command owns Terminal output; this method never prints or persists the token.
    func exchange(_ callback: URL, advice: Advice) async throws -> String {
        let response = try await http.post(
            "https://oauth2.googleapis.com/token", tokenBody(callback, advice: advice), userAgent: userAgent)
        guard let token = response["refresh_token"] as? String, token.isEmpty == false, token.utf8.count <= 8192,
            token.rangeOfCharacter(from: .whitespacesAndNewlines) == nil
        else {
            throw SignInFailure("No valid refresh credential returned")
        }
        return token
    }
}

// Accept only the Google Accounts HTTPS origin, with no user information or nonstandard port.
func validGoogle(_ url: URLComponents) -> Bool {
    url.scheme == "https" && url.host == "accounts.google.com" && url.user == nil && url.password == nil
        && (url.port == nil || url.port == 443)
}

// Extract one authorization code from the final native callback, without following URLs.
// Require the expected destination and, when Google issued a state value, that same state.
func callbackCode(_ callback: URL, expected: URL, advice: URL) throws -> String {
    guard callback.absoluteString.utf8.count <= 32768,
        let url = URLComponents(url: callback, resolvingAgainstBaseURL: false),
        let target = URLComponents(url: expected, resolvingAgainstBaseURL: false), url.scheme == target.scheme,
        url.host == target.host, url.path == target.path, url.user == nil, url.password == nil, url.fragment == nil
    else {
        throw SignInFailure("Callback destination does not match this sign-in attempt")
    }

    // Reject denial and ambiguous code/state parameters before considering a code value.
    let items = url.queryItems ?? []
    guard items.filter({ $0.name == "code" || $0.name == "authorization_code" }).count == 1,
        items.contains(where: { $0.name == "error" }) == false,
        items.filter({ $0.name == "state" }).count <= 1
    else {
        throw SignInFailure("Callback has no unambiguous authorization code")
    }

    // Some server routes omit state. Validate it when supplied rather than inventing
    // a local state value that would no longer match the issued sign-in request.
    if let state = URLComponents(url: advice, resolvingAgainstBaseURL: false)?.queryItems?.first(where: {
        $0.name == "state"
    })?.value {
        guard items.first(where: { $0.name == "state" })?.value == state else {
            throw SignInFailure("Callback state does not match this sign-in attempt")
        }
    }

    // The returned value is data for the fixed token endpoint, never a navigation target.
    guard let code = items.first(where: { $0.name == "code" || $0.name == "authorization_code" })?.value,
        code.isEmpty == false, code.utf8.count <= 8192, code.rangeOfCharacter(from: .whitespacesAndNewlines) == nil
    else {
        throw SignInFailure("Callback contains no valid authorization code")
    }
    return code
}
