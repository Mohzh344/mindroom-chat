import Foundation
import MatrixRustSDK
import MindRoomWatchKit

/// Reject redirects, including same-origin ones: neither the Matrix credential nor the audience-bound
/// OpenID token should be replayed to a different endpoint. Keep HTTP and WebSocket cookie-free.
final class CallNetwork: NSObject, URLSessionTaskDelegate, Sendable {
    static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: CallNetwork(), delegateQueue: nil)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

extension MindRoomAPISession {
    init() { self.init { try await CallNetwork.session.data(for: $0) } }
}

extension MatrixRustSDK.Session {
    var callCredentials: MindRoomAPISession.Credentials {
        .init(userId: userId, homeserverUrl: homeserverUrl, accessToken: accessToken)
    }
}
