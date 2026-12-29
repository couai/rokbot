package dev.rokbot.nativeapp;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class GatewayEndpointRouterFrpTest {

    @Test
    public void classifiesPrivateLoopbackAndInternalHosts() {
        // RFC1918
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("192.168.1.5"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("10.0.0.1"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("172.16.0.1"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("172.31.255.254"));
        // CGNAT & link-local
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("100.64.0.1"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("169.254.1.1"));
        // Loopback
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("127.0.0.1"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("localhost"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("foo.localhost"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("[::1]"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("0.0.0.0"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("::"));
        // IPv4-mapped IPv6
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("[::ffff:192.168.1.5]"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("[::ffff:c0a8:0105]"));
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("[::ffff:8.8.8.8]"));
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("[::ffff:0808:0808]"));
        // IPv6 ULA & link-local
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("[fd00::1]"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("[fe80::1]"));
        // Internal DNS suffixes and single-label Docker service hostnames
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("nas.local"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("rokbot.internal"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("home.lan"));
        assertTrue(GatewayEndpointRouter.isPrivateOrLoopbackHost("rokbot"));

        // Public hosts
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("frp.example.com"));
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("172.32.0.1"));
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("8.8.8.8"));
        assertFalse(GatewayEndpointRouter.isPrivateOrLoopbackHost("[2001:4860:4860::8888]"));
    }

    @Test
    public void preservesReachableGatewayUrlBehindFrpAndReverseProxies() {
        // Public HTTP FRP + private LAN IP
        assertEquals(
                "http://frp.example.com:18990",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "http://frp.example.com:18990/",
                        "http://192.168.1.5:18990/"
                )
        );
        // Public HTTPS FRP + private LAN / RFC1918 / Docker service hostname
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "https://frp.example.com/",
                        "http://192.168.1.5:18990"
                )
        );
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "https://frp.example.com",
                        "https://10.0.0.5:18990"
                )
        );
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "https://frp.example.com",
                        "http://rokbot:18990"
                )
        );
        // LAN IP + different Docker bridge IP / loopback
        assertEquals(
                "http://192.168.1.10:18990",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "http://192.168.1.10:18990",
                        "http://172.17.0.2:18990"
                )
        );
        assertEquals(
                "http://192.168.1.10:18990",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "http://192.168.1.10:18990",
                        "http://127.0.0.1:18990"
                )
        );
        // HTTPS -> HTTP downgrade guard
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "https://frp.example.com",
                        "http://frp.example.com"
                )
        );
        // Public HTTP -> public HTTPS canonical ROKBOT_PUBLIC_URL upgrade allowed
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "http://frp.example.com:18990",
                        "https://frp.example.com/"
                )
        );
        // Loopback -> loopback canonical port allowed
        assertEquals(
                "http://127.0.0.1:18990",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl(
                        "http://127.0.0.1:8000",
                        "http://127.0.0.1:18990/"
                )
        );
        // Empty / malformed reported URLs preserve entered URL
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl("https://frp.example.com/", "")
        );
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl("https://frp.example.com", "not a url")
        );
        assertEquals(
                "https://frp.example.com",
                GatewayEndpointRouter.resolveCanonicalGatewayUrl("https://frp.example.com", "ftp://frp.example.com")
        );
    }
}
