package com.stratum.solver

import com.google.auth.oauth2.TokenVerifier
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class OidcTokenVerifierTest {
    private val audience = "https://stratum-solver-gobyobi4pa-uc.a.run.app"
    private val caller = "531671963823-compute@developer.gserviceaccount.com"
    private val now = 1_700_000_000L

    private fun claims(
        issuer: String? = "https://accounts.google.com",
        audiences: Set<String> = setOf(audience),
        email: String? = caller,
        emailVerified: Boolean = true,
        exp: Long? = now + 300,
    ) = VerifiedOidcClaims(
        issuer = issuer,
        audiences = audiences,
        email = email,
        emailVerified = emailVerified,
        expirationTimeSeconds = exp,
    )

    @Test
    fun `fails closed when expected audiences is empty`() {
        val auth = GoogleOidcAuthenticator(
            expectedAudiences = emptySet(),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims() },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, auth.authenticate("Bearer valid"))
    }

    @Test
    fun `rejects missing or malformed Authorization header`() {
        val auth = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims() },
        )
        for (header in listOf(null, "", "   ", "Basic abc", "Bearer", "Bearer a b")) {
            assertInstanceOf(AuthResult.Unauthorized::class.java, auth.authenticate(header))
        }
        assertNull(GoogleOidcAuthenticator.extractBearerToken("Bearer"))
    }

    @Test
    fun `rejects verification exceptions, wrong issuer, expired token, and audience mismatch`() {
        val failingAuth = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { throw TokenVerifier.VerificationException("bad sig") },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, failingAuth.authenticate("Bearer tok"))

        val wrongIssuer = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(issuer = "https://evil.example.com") },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, wrongIssuer.authenticate("Bearer tok"))

        val expired = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(exp = now) },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, expired.authenticate("Bearer tok"))

        val missingExp = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(exp = null) },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, missingExp.authenticate("Bearer tok"))

        val wrongAudience = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(audiences = setOf("https://other.run.app")) },
        )
        assertInstanceOf(AuthResult.Unauthorized::class.java, wrongAudience.authenticate("Bearer tok"))
    }

    @Test
    fun `enforces caller email allowlist and emailVerified flag`() {
        val auth = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            allowedEmails = setOf(caller),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(emailVerified = false) },
        )
        assertInstanceOf(AuthResult.Forbidden::class.java, auth.authenticate("Bearer tok"))

        val wrongEmail = GoogleOidcAuthenticator(
            expectedAudiences = setOf(audience),
            allowedEmails = setOf(caller),
            nowSecondsProvider = { now },
            tokenVerifierFn = { claims(email = "attacker@example.com", emailVerified = true) },
        )
        assertInstanceOf(AuthResult.Forbidden::class.java, wrongEmail.authenticate("Bearer tok"))
    }

    @Test
    fun `accepts valid token with trailing-slash normalized audience and case-insensitive email`() {
        val auth = GoogleOidcAuthenticator.fromEnvironment(
            mapOf(
                GoogleOidcAuthenticator.SOLVER_AUTH_AUDIENCE_ENV to " $audience/ ",
                GoogleOidcAuthenticator.SOLVER_ALLOWED_CALLER_EMAILS_ENV to " $caller ",
            ),
        )
        val withMock = GoogleOidcAuthenticator(
            expectedAudiences = auth.expectedAudiences,
            allowedEmails = auth.allowedEmails,
            nowSecondsProvider = { now },
            tokenVerifierFn = {
                claims(
                    audiences = setOf(audience),
                    email = caller.uppercase(),
                    emailVerified = true,
                )
            },
        )
        val res = withMock.authenticate("bearer tok-123")
        val ok = assertInstanceOf(AuthResult.Authorized::class.java, res)
        assertEquals(caller, ok.email)
    }
}
