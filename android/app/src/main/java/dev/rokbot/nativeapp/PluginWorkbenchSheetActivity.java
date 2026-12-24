package dev.rokbot.nativeapp;

/**
 * Floating bottom-sheet drawer presentation of {@link PluginWorkbenchActivity}.
 * Launched when tapping an in-chat Coding Task Card so the chat stays visible behind the dimmed
 * scrim, with a one-tap "Full Page" control to expand seamlessly in place without reloading.
 */
public class PluginWorkbenchSheetActivity extends PluginWorkbenchActivity {
    @Override
    protected boolean startInDrawerMode() {
        return true;
    }
}
