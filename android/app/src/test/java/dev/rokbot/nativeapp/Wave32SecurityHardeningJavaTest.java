package dev.rokbot.nativeapp;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import androidx.test.core.app.ApplicationProvider;

import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
public class Wave32SecurityHardeningJavaTest {

    private Context context;

    @Before
    public void setUp() {
        context = ApplicationProvider.getApplicationContext();
    }

    @Test
    public void isAllowedVncWebViewUrl_allowsOnlyLoopbackHttpOnProxyPort() {
        int port = 43210;
        assertTrue(ComputerViewerActivity.isAllowedVncWebViewUrl(
                "http://127.0.0.1:43210/__gb_auth/secret?next=%2Fvnc%2Fdesktop%2F", port));
        assertTrue(ComputerViewerActivity.isAllowedVncWebViewUrl(
                "http://127.0.0.1:43210/vnc/desktop/?autoconnect=true", port));
        assertTrue(ComputerViewerActivity.isAllowedVncWebViewUrl(
                "HTTP://127.0.0.1:43210/", port));

        // Invalid proxy port or blank/null URL
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://127.0.0.1:43210/", 0));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://127.0.0.1:43210/", -1));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl(null, port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("   ", port));

        // Scheme, host, port, and userInfo mismatches
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("https://127.0.0.1:43210/vnc/desktop/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://127.0.0.1:43211/vnc/desktop/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://127.0.0.1/vnc/desktop/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://localhost:43210/vnc/desktop/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://192.168.1.50:43210/vnc/desktop/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("https://evil.example/phish", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://user@127.0.0.1:43210/vnc/", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("http://127.0.0.1:43210@evil.example/", port));

        // Dangerous non-HTTP schemes
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("file:///etc/hosts", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("content://com.android.contacts/data", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("javascript:alert(1)", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("data:text/html,<script>alert(1)</script>", port));
        assertFalse(ComputerViewerActivity.isAllowedVncWebViewUrl("about:blank", port));
    }

    @Test
    public void internalCallIntentProof_rejectsExternalAndTamperedIntents() {
        Intent externalAccept = new Intent(
                Intent.ACTION_VIEW,
                Uri.parse("rokbot://agent/bot-1?incomingCallId=call-1&callAction=accept"));
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, externalAccept));

        Intent externalVoice = new Intent(
                Intent.ACTION_VIEW,
                Uri.parse("rokbot://agent/bot-1?voice=1"));
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, externalVoice));

        Intent forged = new Intent(externalAccept);
        forged.putExtra(NotificationService.EXTRA_CALL_ID, "call-1");
        forged.putExtra(NotificationService.EXTRA_INTERNAL_CALL_PROOF, "forged-proof-value");
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, forged));

        // Legitimate incoming call notification intent
        Intent internalCall = new Intent(
                Intent.ACTION_VIEW,
                Uri.parse("rokbot-local://agent/bot-1?voice=1&incomingCallId=call-99&callAction=accept"));
        internalCall.putExtra(NotificationService.EXTRA_CALL_ID, "call-99");
        NotificationService.stampInternalCallIntent(context, internalCall, "call-99");
        assertTrue(NotificationService.isVerifiedInternalCallIntent(context, internalCall));

        // Tampering with URI or callId invalidates proof
        Intent tamperedUri = new Intent(internalCall);
        tamperedUri.setData(Uri.parse("rokbot-local://agent/bot-2?voice=1&incomingCallId=call-99&callAction=accept"));
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, tamperedUri));

        Intent tamperedCallId = new Intent(internalCall);
        tamperedCallId.putExtra(NotificationService.EXTRA_CALL_ID, "call-100");
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, tamperedCallId));

        // Legitimate widget voice launch intent (no callId)
        Intent widgetVoice = new Intent(
                Intent.ACTION_VIEW,
                Uri.parse("rokbot-local://agent/scout?voice=1"));
        NotificationService.stampInternalCallIntent(context, widgetVoice, null);
        assertTrue(NotificationService.isVerifiedInternalCallIntent(context, widgetVoice));

        Intent tamperedWidget = new Intent(widgetVoice);
        tamperedWidget.setData(Uri.parse("rokbot-local://agent/other?voice=1"));
        assertFalse(NotificationService.isVerifiedInternalCallIntent(context, tamperedWidget));
    }
}
