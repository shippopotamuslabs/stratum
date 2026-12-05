package com.stratum.solver

import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Test
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets

class ProcessHandlerTest {
    private class RecordingStore : SynthesisJobStore {
        var claimCalled = false

        override fun claim(uid: String, jobId: String): SynthesisJobStore.Claim {
            claimCalled = true
            return SynthesisJobStore.Claim.Missing
        }

        override fun updateIfPresent(uid: String, jobId: String, fields: Map<String, Any>): Boolean = false
    }

    private fun withServer(authenticator: RequestAuthenticator, store: RecordingStore, block: (Int) -> Unit) {
        val worker = SynthesisJobWorker(
            jobs = store,
            blobs = object : SynthesisBlobStore {
                override fun download(storagePath: String): ByteArray = ByteArray(0)
                override fun uploadJson(storagePath: String, json: String) = Unit
            },
            solverBaseUrl = "http://127.0.0.1",
            httpClient = SolverHttpClient { SolverHttpClient.SolveResponse(200, "{}") },
            logger = StructuredLogger("test") { _, _ -> },
        )
        val handler = ProcessHandler(
            worker = worker,
            logger = StructuredLogger("test") { _, _ -> },
            authenticator = authenticator,
        )
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/process", handler)
        server.start()
        try {
            block(server.address.port)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `rejects unauthenticated and forbidden requests before touching worker`() {
        val store = RecordingStore()
        val auth = RequestAuthenticator { header ->
            when (header) {
                "Bearer good" -> AuthResult.Authorized("svc@example.com")
                "Bearer wrong-sa" -> AuthResult.Forbidden("not allowlisted")
                else -> AuthResult.Unauthorized("missing or invalid")
            }
        }
        withServer(auth, store) { port ->
            val client = HttpClient.newHttpClient()
            val unauthReq = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/process"))
                .POST(HttpRequest.BodyPublishers.ofString("""{"uid":"u1","jobId":"j1"}"""))
                .build()
            val unauthRes = client.send(unauthReq, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
            assertEquals(401, unauthRes.statusCode())
            assertFalse(store.claimCalled)

            val forbiddenReq = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/process"))
                .header("Authorization", "Bearer wrong-sa")
                .POST(HttpRequest.BodyPublishers.ofString("""{"uid":"u1","jobId":"j1"}"""))
                .build()
            val forbiddenRes = client.send(forbiddenReq, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
            assertEquals(403, forbiddenRes.statusCode())
            assertFalse(store.claimCalled)

            val okReq = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/process"))
                .header("Authorization", "Bearer good")
                .POST(HttpRequest.BodyPublishers.ofString("""{"uid":"u1","jobId":"j1"}"""))
                .build()
            val okRes = client.send(okReq, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
            assertEquals(200, okRes.statusCode())
            assertEquals("""{"status":"missing"}""", okRes.body())
            assertEquals(true, store.claimCalled)
        }
    }
}
