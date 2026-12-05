package com.stratum.solver

import com.google.auth.oauth2.TokenVerifier

/** Result of authenticating an inbound `/process` HTTP request. */
sealed interface AuthResult {
    data class Authorized(val email: String?) : AuthResult
    data class Unauthorized(val reason: String) : AuthResult
    data class Forbidden(val reason: String) : AuthResult
}

/** Verified claims extracted from a Google OIDC ID token. */
data class VerifiedOidcClaims(
    val issuer: String?,
    val audiences: Set<String>,
    val email: String?,
    val emailVerified: Boolean,
    val expirationTimeSeconds: Long?,
)

fun interface RequestAuthenticator {
    fun authenticate(authorizationHeader: String?): AuthResult
}

/**
 * Verifies inbound Google OIDC ID tokens (`Authorization: Bearer <token>`) against
 * [expectedAudiences] and optional [allowedEmails].
 *
 * Fails closed whenever [expectedAudiences] is empty, the header is missing/malformed,
 * signature/expiry/issuer/audience verification fails, or caller email is not allowlisted.
 */
class GoogleOidcAuthenticator(
    expectedAudiences: Set<String>,
    allowedEmails: Set<String> = emptySet(),
    private val nowSecondsProvider: () -> Long = { System.currentTimeMillis() / MILLIS_PER_SECOND },
    private val tokenVerifierFn: (String) -> VerifiedOidcClaims = DEFAULT_TOKEN_VERIFIER,
) : RequestAuthenticator {

    val expectedAudiences: Set<String> = expectedAudiences
        .map { normalizeAudience(it) }
        .filter { it.isNotEmpty() }
        .toSet()

    val allowedEmails: Set<String> = allowedEmails
        .map { it.trim().lowercase() }
        .filter { it.isNotEmpty() }
        .toSet()

    override fun authenticate(authorizationHeader: String?): AuthResult {
        if (expectedAudiences.isEmpty()) {
            return AuthResult.Unauthorized("SOLVER_AUTH_AUDIENCE not configured")
        }
        val token = extractBearerToken(authorizationHeader)
            ?: return AuthResult.Unauthorized("Missing or malformed Bearer token")

        val claims = try {
            tokenVerifierFn(token)
        } catch (e: TokenVerifier.VerificationException) {
            return AuthResult.Unauthorized(e.message ?: "Token verification failed")
        } catch (e: IllegalArgumentException) {
            return AuthResult.Unauthorized(e.message ?: "Invalid token")
        }

        return validateClaims(claims)
    }

    private fun validateClaims(claims: VerifiedOidcClaims): AuthResult {
        val issuer = claims.issuer?.trim()
        if (issuer !in VALID_GOOGLE_ISSUERS) {
            return AuthResult.Unauthorized("Untrusted token issuer")
        }
        val exp = claims.expirationTimeSeconds
        if (exp == null || exp <= nowSecondsProvider()) {
            return AuthResult.Unauthorized("Token expired or missing exp")
        }
        val normalizedTokenAudiences = claims.audiences.map { normalizeAudience(it) }.toSet()
        if (normalizedTokenAudiences.intersect(expectedAudiences).isEmpty()) {
            return AuthResult.Unauthorized("Audience mismatch")
        }
        val callerEmail = claims.email?.trim()?.lowercase()
        if (allowedEmails.isNotEmpty() && (!claims.emailVerified || callerEmail !in allowedEmails)) {
            return AuthResult.Forbidden("Caller not in allowlist")
        }
        return AuthResult.Authorized(callerEmail)
    }

    companion object {
        const val SOLVER_AUTH_AUDIENCE_ENV = "SOLVER_AUTH_AUDIENCE"
        const val SOLVER_ALLOWED_CALLER_EMAILS_ENV = "SOLVER_ALLOWED_CALLER_EMAILS"
        private const val MILLIS_PER_SECOND = 1000L
        private val VALID_GOOGLE_ISSUERS = setOf("https://accounts.google.com", "accounts.google.com")
        private val WHITESPACE_REGEX = Regex("\\s+")

        private val DEFAULT_VERIFIER: TokenVerifier by lazy {
            TokenVerifier.newBuilder().build()
        }

        private val DEFAULT_TOKEN_VERIFIER: (String) -> VerifiedOidcClaims = { token ->
            val jws = DEFAULT_VERIFIER.verify(token)
            val payload = jws.payload
            val audSet = payload.audienceAsList
                ?.mapNotNull { it?.takeIf { s -> s.isNotBlank() } }
                ?.toSet()
                ?: emptySet()
            val email = payload["email"] as? String
            val emailVerified = payload["email_verified"] as? Boolean ?: false
            VerifiedOidcClaims(
                issuer = payload.issuer,
                audiences = audSet,
                email = email,
                emailVerified = emailVerified,
                expirationTimeSeconds = payload.expirationTimeSeconds,
            )
        }

        fun fromEnvironment(env: Map<String, String> = System.getenv()): GoogleOidcAuthenticator {
            val audiences = parseCsv(env[SOLVER_AUTH_AUDIENCE_ENV])
                .map { normalizeAudience(it) }
                .filter { it.isNotEmpty() }
                .toSet()
            val emails = parseCsv(env[SOLVER_ALLOWED_CALLER_EMAILS_ENV])
                .map { it.lowercase() }
                .filter { it.isNotEmpty() }
                .toSet()
            return GoogleOidcAuthenticator(
                expectedAudiences = audiences,
                allowedEmails = emails,
            )
        }

        internal fun extractBearerToken(header: String?): String? {
            if (header.isNullOrBlank()) return null
            val parts = header.trim().split(WHITESPACE_REGEX)
            if (parts.size != 2 || !parts[0].equals("Bearer", ignoreCase = true) || parts[1].isEmpty()) {
                return null
            }
            return parts[1]
        }

        private fun normalizeAudience(value: String): String = value.trim().trimEnd('/')

        private fun parseCsv(raw: String?): List<String> =
            raw?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
    }
}
