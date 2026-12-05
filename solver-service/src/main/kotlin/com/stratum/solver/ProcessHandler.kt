package com.stratum.solver

import com.stratum.domain.json.jsonString
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpHandler
import java.io.IOException
import java.io.InputStream
import java.nio.charset.StandardCharsets

/**
 * `POST /process` — body `{ "uid", "jobId" }`.
 *
 * Requires a valid Google OIDC ID token on `Authorization: Bearer <token>` before reading
 * the body or invoking [worker]. Runs the full claim+solve synchronously so Cloud Run
 * request-based CPU stays allocated. Returns 2xx after the worker finishes so the Node
 * dispatcher can treat non-2xx as dispatch failure only when the job is still active
 * (never clobber `ready`).
 */
class ProcessHandler(
    private val worker: SynthesisJobWorker = SynthesisJobWorker(),
    private val logger: StructuredLogger = StructuredLogger(StructuredLog.SERVICE_NAME),
    private val authenticator: RequestAuthenticator = GoogleOidcAuthenticator.fromEnvironment(),
) : HttpHandler {
    override fun handle(exchange: HttpExchange) {
        try {
            if (!exchange.requestMethod.equals("POST", ignoreCase = true)) {
                respond(exchange, HTTP_METHOD_NOT_ALLOWED, """{"error":"Method not allowed"}""")
                return
            }
            when (val auth = authenticator.authenticate(exchange.requestHeaders.getFirst("Authorization"))) {
                is AuthResult.Unauthorized -> {
                    logger.warn("unauthorized process request", extra = listOf("reason" to auth.reason))
                    respond(exchange, HTTP_UNAUTHORIZED, jsonError("Unauthorized"))
                    return
                }
                is AuthResult.Forbidden -> {
                    logger.warn("forbidden process request", extra = listOf("reason" to auth.reason))
                    respond(exchange, HTTP_FORBIDDEN, jsonError("Forbidden"))
                    return
                }
                is AuthResult.Authorized -> Unit
            }

            val body = readBoundedUtf8(exchange.requestBody, MAX_PROCESS_BODY_BYTES)
            if (body == null) {
                respond(exchange, HTTP_BAD_REQUEST, jsonError("Request body too large"))
                return
            }
            val request = try {
                ProcessRequestParser.parse(body)
            } catch (e: IllegalArgumentException) {
                // Client-shape error, no exception to report: WARNING, not Error Reporting.
                logger.warn(
                    "bad process request",
                    extra = listOf("detail" to e.message.orEmpty()),
                )
                respond(exchange, HTTP_BAD_REQUEST, jsonError("Invalid body"))
                return
            }

            val outcome = worker.process(request)
            val (code, payload) = when (outcome) {
                is SynthesisJobWorker.Outcome.JobMissing ->
                    HTTP_OK to """{"status":"missing"}"""
                is SynthesisJobWorker.Outcome.Skipped ->
                    HTTP_OK to """{"status":"skipped","reason":${jsonString(outcome.reason)}}"""
                is SynthesisJobWorker.Outcome.Ready ->
                    HTTP_OK to """{"status":"ready","resultStoragePath":${jsonString(outcome.resultStoragePath)}}"""
                is SynthesisJobWorker.Outcome.Failed ->
                    // Still 200: failure is recorded on the job doc; Node must not clobber terminal state.
                    HTTP_OK to """{"status":"failed"}"""
            }
            respond(exchange, code, payload)
        } catch (t: Throwable) {
            logger.reportError("unhandled process failure", t)
            try {
                respond(exchange, HTTP_INTERNAL_ERROR, jsonError("Internal solver error"))
            } catch (_: IOException) {
                // Client gone.
            }
        }
    }

    private fun readBoundedUtf8(input: InputStream, maxBytes: Int): String? {
        val chunk = input.readNBytes(maxBytes + 1)
        if (chunk.size > maxBytes) {
            return null
        }
        return chunk.toString(StandardCharsets.UTF_8)
    }

    private fun respond(exchange: HttpExchange, status: Int, body: String) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        exchange.responseHeaders.set("Content-Type", "application/json; charset=utf-8")
        exchange.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
        if (bytes.isNotEmpty()) {
            exchange.responseBody.use { it.write(bytes) }
        } else {
            exchange.responseBody.close()
        }
    }

    private fun jsonError(message: String): String =
        """{"error":${jsonString(message)}}"""

    private companion object {
        const val HTTP_OK = 200
        const val HTTP_BAD_REQUEST = 400
        const val HTTP_UNAUTHORIZED = 401
        const val HTTP_FORBIDDEN = 403
        const val HTTP_METHOD_NOT_ALLOWED = 405
        const val HTTP_INTERNAL_ERROR = 500
        const val MAX_PROCESS_BODY_BYTES = 64 * 1024
    }
}
