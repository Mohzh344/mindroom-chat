import Foundation

/// Checks the watch's own Matrix token, not the API session that authorized its call.
public enum MatrixDeviceRevalidation {
    public enum StopReason: Equatable, Sendable {
        case authRevoked
        case verificationUnavailable
    }

    enum ProbeResult: Equatable {
        case success
        case authRevoked
        case inconclusive
    }

    private struct WhoAmI: Decodable {
        let user_id: String
    }

    private struct MatrixError: Decodable {
        let errcode: String
    }

    /// The wrist-down task owns the failure streak. Cancellation (including foregrounding) discards it.
    public static func watch(homeserver: String, accessToken: String, interval: Duration = .seconds(25),
                             load: @Sendable (URLRequest) async throws -> (Data, URLResponse)) async -> StopReason? {
        var consecutiveFailures = 0
        let clock = ContinuousClock()
        var nextCheck = clock.now.advanced(by: interval)
        while !Task.isCancelled {
            do { try await clock.sleep(until: nextCheck) } catch { return nil }
            // Keep time spent waiting for HTTP from accumulating between checks.
            nextCheck = clock.now.advanced(by: interval)
            let result = await probe(homeserver: homeserver, accessToken: accessToken, load: load)
            guard !Task.isCancelled else { return nil }
            switch result {
            case .success:
                consecutiveFailures = 0
            case .authRevoked:
                return .authRevoked
            case .inconclusive:
                consecutiveFailures += 1
                if consecutiveFailures == 3 { return .verificationUnavailable }
            }
        }
        return nil
    }

    /// Failure to reach the homeserver is not evidence that it revoked the device.
    static func probe(homeserver: String, accessToken: String,
                      load: @Sendable (URLRequest) async throws -> (Data, URLResponse)) async -> ProbeResult {
        guard let url = CallURLs.whoAmIURL(homeserver: homeserver), !Task.isCancelled else { return .inconclusive }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")

        guard let (data, response) = try? await load(request),
              let status = (response as? HTTPURLResponse)?.statusCode else { return .inconclusive }
        switch status {
        case 200:
            if let identity = try? JSONDecoder().decode(WhoAmI.self, from: data), !identity.user_id.isEmpty {
                return .success
            }
        case 401:
            return .authRevoked
        case 400, 403:
            if (try? JSONDecoder().decode(MatrixError.self, from: data))?.errcode == "M_UNKNOWN_TOKEN" {
                return .authRevoked
            }
        default:
            break
        }
        return .inconclusive
    }
}
