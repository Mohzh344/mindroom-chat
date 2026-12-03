import Foundation
import MatrixRustSDK
import MindRoomWatchKit

/// Sends the Matrix SDK's requests with URLSession. A watch gives an app no sockets, which the SDK's own HTTP
/// client needs, so its requests would never leave the watch (Apple TN3135, "Low-level networking on watchOS").
/// The simulator allows them: only a real watch shows the difference.
///
/// It sends what the SDK built (method, URL, headers, body) and hands back the status, headers and body. It
/// keeps no cache and no cookies, follows redirects, and reports no upload progress.
final class URLSessionTransport: HttpTransport, @unchecked Sendable {
    static let shared = URLSessionTransport()

    private let session: URLSession

    private init() {
        let configuration = URLSessionConfiguration.ephemeral
        // The SDK keeps what it needs in its own store and sets every header itself.
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        // Two syncs wait on the server at once, and over HTTP/1.1 each holds a connection of its own.
        configuration.httpMaximumConnectionsPerHost = 8
        configuration.httpAdditionalHeaders = ["User-Agent": "MindRoom Apple Watch"]
        session = URLSession(configuration: configuration, delegate: KeepAuthorization(), delegateQueue: nil)
    }

    /// A bounded direct Matrix request using the same redirect policy as SDK requests.
    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }

    func send(request: HttpTransportRequest) async -> HttpTransportResult {
        guard let url = RequestURL.make(request.url) else { return .failure(message: "not a URL") }
        var urlRequest = URLRequest(url: url)
        urlRequest.httpMethod = request.method
        for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
        if !request.body.isEmpty { urlRequest.httpBody = request.body }
        // The SDK gives up on a request that takes too long, which cancels it here; this is for one it forgot.
        urlRequest.timeoutInterval = 300
        #if DEBUG
        E2EHooks.trace("http \(request.method) \(url.path)")
        #endif
        do {
            let (body, response) = try await data(for: urlRequest)
            guard let response = response as? HTTPURLResponse else { return .failure(message: "not an HTTP response") }
            #if DEBUG
            E2EHooks.trace("http done \(url.path) \(body.count)")
            #endif
            var headers: [String: String] = [:]
            for (name, value) in response.allHeaderFields {
                if let name = name as? String, let value = value as? String { headers[name] = value }
            }
            return .response(status: UInt16(response.statusCode), headers: headers, body: body)
        } catch {
            // The SDK gave up on the request and takes no answer. UniFFI 0.32 does not free the answer to a
            // call it dropped, so this one is as small as an answer gets.
            if Task.isCancelled { return .failure(message: "") }
            return .failure(message: error.localizedDescription)
        }
    }
}

/// URLSession leaves Authorization out of a request it redirects. The SDK's own client kept it on the same origin,
/// which a reverse proxy that moves a path relies on; another origin (a media host) still gets none.
private final class KeepAuthorization: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        var request = request
        if let authorization = task.originalRequest?.value(forHTTPHeaderField: "Authorization"),
           RequestURL.sameOrigin(task.originalRequest?.url, request.url) {
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
        }
        completionHandler(request)
    }
}
