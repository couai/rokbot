package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.graphics.Typeface;
import android.text.Editable;
import android.text.Layout;
import android.text.Selection;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
import android.view.View;
import android.widget.EditText;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.WeakHashMap;

/**
 * Formats `@pluginName` tokens inside the chat composer EditText as styled interactive
 * hyperlinks (blue, bold, underlined) with zero raw code brackets, and resolves screen-space
 * taps onto those spans so users can inspect plugin details in {@link PluginDetailSheet}.
 */
final class ComposerPluginMentions {
    static final class MentionMarkerSpan {
        final ComposerPlusSheet.PluginOption option;
        final String token;

        MentionMarkerSpan(ComposerPlusSheet.PluginOption option, String token) {
            this.option = option;
            this.token = token;
        }
    }

    private static final WeakHashMap<Editable, List<Object>> sAppliedSpans = new WeakHashMap<>();
    private static final WeakHashMap<EditText, String> sWatchedLastState = new WeakHashMap<>();
    private static WeakReference<Activity> sActivePopupActivity = new WeakReference<>(null);
    private static WeakReference<EditText> sActivePopupEdit = new WeakReference<>(null);

    private ComposerPluginMentions() {}

    static void refreshActivePopupOnMain() {
        Activity act = sActivePopupActivity.get();
        EditText ed = sActivePopupEdit.get();
        if (act == null || ed == null || act.isFinishing() || act.isDestroyed() || !ComposerMentionPopup.isShowing()) {
            return;
        }
        act.runOnUiThread(() -> {
            if (!act.isFinishing() && !act.isDestroyed() && ed.isAttachedToWindow() && ComposerMentionPopup.isShowing()) {
                Editable text = ed.getText();
                if (text != null) {
                    updateMentionPopupForTrigger(act, ed, text, -1);
                }
            }
        });
    }

    private static boolean isAtChar(char c) {
        return c == '@' || c == '\uFF20';
    }

    private static boolean containsAtChar(String s) {
        return s != null && (s.indexOf('@') >= 0 || s.indexOf('\uFF20') >= 0);
    }

    private static String stateKeyFor(EditText editText, CharSequence cs) {
        String txt = cs != null ? cs.toString() : "";
        int caret = editText.getSelectionEnd();
        return txt + "|" + caret;
    }

    static void attach(Activity activity, EditText editText) {
        if (activity == null || editText == null) return;
        try {
            if (!sWatchedLastState.containsKey(editText)) {
                sWatchedLastState.put(editText, "");
                final boolean[] reapplying = new boolean[1];
                final int[] pendingDelete = new int[]{-1, -1};
                final int[] lastEditCaret = new int[]{-1};
                editText.addTextChangedListener(new TextWatcher() {
                    @Override
                    public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                        pendingDelete[0] = -1;
                        pendingDelete[1] = -1;
                        if (reapplying[0] || !(s instanceof Spanned) || count <= 0 || after >= count) return;
                        Spanned spanned = (Spanned) s;
                        MentionMarkerSpan[] markers = spanned.getSpans(0, spanned.length(), MentionMarkerSpan.class);
                        if (markers == null || markers.length == 0) return;

                        int netRemoved = count - after;
                        int delEndBefore = start + count;
                        for (MentionMarkerSpan m : markers) {
                            int mStart = spanned.getSpanStart(m);
                            int mEnd = spanned.getSpanEnd(m);
                            if (mStart < 0 || mEnd <= mStart) continue;
                            // Case A: backspace deleted the trailing space right after `@pluginName`
                            if (count == 1 && after == 0 && start == mEnd && s.charAt(start) == ' ') {
                                pendingDelete[0] = mStart;
                                pendingDelete[1] = mEnd;
                                return;
                            }
                            // Case B: deletion overlapped any character inside `@pluginName`
                            if (start < mEnd && delEndBefore > mStart) {
                                int remStart = Math.min(mStart, start);
                                int remEnd = Math.max(remStart, mEnd - netRemoved);
                                // Also absorb the single trailing separator space if it was left intact
                                if (delEndBefore <= mEnd && mEnd < s.length() && s.charAt(mEnd) == ' ') {
                                    remEnd++;
                                }
                                if (remEnd > remStart) {
                                    pendingDelete[0] = remStart;
                                    pendingDelete[1] = remEnd;
                                    return;
                                }
                            }
                        }
                    }

                    @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                        if (!reapplying[0] && count > 0) {
                            lastEditCaret[0] = start + count;
                        } else if (!reapplying[0]) {
                            lastEditCaret[0] = start;
                        }
                    }

                    @Override
                    public void afterTextChanged(Editable s) {
                        if (reapplying[0] || s == null) return;
                        reapplying[0] = true;
                        try {
                            if (pendingDelete[0] >= 0 && pendingDelete[1] > pendingDelete[0]) {
                                int dStart = Math.max(0, Math.min(pendingDelete[0], s.length()));
                                int dEnd = Math.max(dStart, Math.min(pendingDelete[1], s.length()));
                                pendingDelete[0] = -1;
                                pendingDelete[1] = -1;
                                if (dEnd > dStart) {
                                    s.delete(dStart, dEnd);
                                    lastEditCaret[0] = dStart;
                                }
                            }
                            applySpans(activity, s);
                        } finally {
                            reapplying[0] = false;
                        }
                        final int hintCaret = lastEditCaret[0];
                        lastEditCaret[0] = -1;
                        sWatchedLastState.put(editText, stateKeyFor(editText, s));
                        updateMentionPopupForTrigger(activity, editText, s, hintCaret);
                        // Post once after IME/Selection settles so caret at start=0 -> 1 never skips `@`
                        editText.post(() -> {
                            if (!activity.isFinishing() && !activity.isDestroyed() && editText.isAttachedToWindow()) {
                                Editable cur = editText.getText();
                                if (cur != null) {
                                    sWatchedLastState.put(editText, stateKeyFor(editText, cur));
                                    updateMentionPopupForTrigger(activity, editText, cur, -1);
                                }
                            }
                        });
                    }
                });
                editText.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                    @Override public void onViewAttachedToWindow(View v) {}
                    @Override public void onViewDetachedFromWindow(View v) { ComposerMentionPopup.dismiss(); }
                });
            }
            Editable ed = editText.getText();
            if (ed != null) {
                applySpans(activity, ed);
                String stateKey = stateKeyFor(editText, ed);
                if (editText.hasFocus() && !stateKey.equals(sWatchedLastState.get(editText)) && containsAtChar(ed.toString())) {
                    sWatchedLastState.put(editText, stateKey);
                    updateMentionPopupForTrigger(activity, editText, ed, editText.getSelectionEnd());
                } else {
                    sWatchedLastState.put(editText, stateKey);
                }
            }
            ComposerPlusSheet.prefetchAsync(activity, null);
            ComposerPlusSheet.prefetchBotsAsync(activity, null);
        } catch (Throwable t) {
            android.util.Log.w("RokBotMention", "attach failed", t);
        }
    }

    static void replaceTriggerWithBotMention(Activity activity, EditText composer,
                                             int triggerStart, int triggerEnd,
                                             ComposerPlusSheet.BotOption bot) {
        if (activity == null || composer == null || bot == null) return;
        attach(activity, composer);
        Editable ed = composer.getText();
        if (ed == null) return;

        String label = bot.isEveryone
                ? "everyone"
                : (bot.name != null && !bot.name.trim().isEmpty() ? bot.name.trim() : bot.id);
        int safeStart = Math.max(0, Math.min(triggerStart, ed.length()));
        int safeEnd = Math.max(safeStart, Math.min(triggerEnd, ed.length()));
        String token = "@" + label + " ";

        ed.replace(safeStart, safeEnd, token);
        int cursorPos = Math.min(ed.length(), safeStart + token.length());
        try {
            Selection.setSelection(ed, cursorPos);
            composer.setSelection(cursorPos);
        } catch (Throwable ignored) {}
        ComposerMentionPopup.dismiss();
    }

    static void replaceTriggerWithMention(Activity activity, EditText composer,
                                          int triggerStart, int triggerEnd,
                                          ComposerPlusSheet.PluginOption option, String displayName) {
        if (activity == null || composer == null || option == null) return;
        attach(activity, composer);
        Editable ed = composer.getText();
        if (ed == null) return;

        String label = (displayName != null && !displayName.trim().isEmpty())
                ? displayName.trim()
                : ComposerPlusSheet.resolveDisplayName(activity, option);
        if (label.isEmpty()) label = option.id;

        int safeStart = Math.max(0, Math.min(triggerStart, ed.length()));
        int safeEnd = Math.max(safeStart, Math.min(triggerEnd, ed.length()));
        String token = "@" + label + " ";

        ed.replace(safeStart, safeEnd, token);
        int cursorPos = Math.min(ed.length(), safeStart + token.length());
        try {
            Selection.setSelection(ed, cursorPos);
            composer.setSelection(cursorPos);
        } catch (Throwable ignored) {}
        applySpans(activity, ed);
        ComposerMentionPopup.dismiss();
    }

    private static void updateMentionPopupForTrigger(Activity activity, EditText editText, Editable s, int hintCaret) {
        if (activity == null || editText == null || s == null || !editText.isAttachedToWindow()) {
            ComposerMentionPopup.dismiss();
            return;
        }
        String text = s.toString();
        int caret = editText.getSelectionEnd();
        if (caret < 0) {
            caret = Selection.getSelectionEnd(s);
        }
        if ((caret <= 0 || caret > text.length()) && hintCaret > 0 && hintCaret <= text.length()) {
            caret = hintCaret;
        }
        if (caret < 0 || caret > text.length()) caret = text.length();

        int atIdx = findActiveTriggerAt(s, text, caret);
        List<ComposerPlusSheet.PluginOption> all = ComposerPlusSheet.getCachedOptions();
        int cacheSize = all != null ? all.size() : 0;
        if (atIdx < 0) {
            if (containsAtChar(text)) {
                android.util.Log.i("RokBotMention", "trigger len=" + text.length() + " caret=" + caret + " atIdx=-1 cache=" + cacheSize + " filtered=0");
            } else if (s.length() == 1) {
                android.util.Log.i("RokBotMention", "singleChar=0x" + Integer.toHexString(s.charAt(0)));
            }
            ComposerMentionPopup.dismiss();
            return;
        }
        String query = text.substring(atIdx + 1, caret).trim();
        if ((all == null || all.isEmpty()) && !ComposerPlusSheet.hasLoadedPluginsOnce()) {
            android.util.Log.i("RokBotMention", "trigger len=" + text.length() + " caret=" + caret + " atIdx=" + atIdx + " plugins=0; prefetching...");
            ComposerPlusSheet.prefetchAsync(activity, () -> {
                if (editText.isAttachedToWindow()) {
                    Editable cur = editText.getText();
                    if (cur != null) updateMentionPopupForTrigger(activity, editText, cur, -1);
                }
            });
        }
        String currentAgentId = resolveActiveAgentId(editText);
        List<ComposerPlusSheet.BotOption> allBots = ComposerPlusSheet.getBotsForAgent(currentAgentId);
        if (allBots == null || allBots.isEmpty()) {
            ComposerPlusSheet.prefetchBotsAsync(activity, () -> {
                if (editText.isAttachedToWindow()) {
                    Editable cur = editText.getText();
                    if (cur != null) updateMentionPopupForTrigger(activity, editText, cur, -1);
                }
            });
        }
        List<ComposerPlusSheet.BotOption> filteredBots = filterBots(allBots, query);
        List<ComposerPlusSheet.PluginOption> filtered = (all != null && !all.isEmpty())
                ? filterPlugins(activity, all, query)
                : java.util.Collections.emptyList();
        android.util.Log.i("RokBotMention", "trigger len=" + text.length() + " caret=" + caret + " atIdx=" + atIdx
                + " agent=" + currentAgentId + " bots=" + filteredBots.size() + " plugins=" + filtered.size());
        if (filteredBots.isEmpty() && filtered.isEmpty()) {
            ComposerMentionPopup.dismiss();
            return;
        }
        sActivePopupActivity = new WeakReference<>(activity);
        sActivePopupEdit = new WeakReference<>(editText);
        final int trigStart = atIdx;
        final int trigEnd = caret;
        ComposerMentionPopup.showOrUpdate(activity, editText, query, filteredBots, filtered, new ComposerMentionPopup.Listener() {
            @Override
            public void onSelectBot(ComposerPlusSheet.BotOption bot) {
                replaceTriggerWithBotMention(activity, editText, trigStart, trigEnd, bot);
            }

            @Override
            public void onSelectPlugin(ComposerPlusSheet.PluginOption option, String displayName) {
                replaceTriggerWithMention(activity, editText, trigStart, trigEnd, option, displayName);
            }

            @Override
            public void onOpenPluginUi(ComposerPlusSheet.PluginOption option) {
                RokBotBootstrap.openPluginUiFromMention(activity, option);
            }
        });
    }

    private static String resolveActiveAgentId(EditText editText) {
        String navId = ComposerSuggestionsOverlay.getActiveAgentId();
        String hintName = extractAskHintName(editText != null ? editText.getHint() : null);
        if (hintName != null) {
            String byHint = ComposerPlusSheet.findUniqueConversationIdByName(hintName);
            if (byHint != null && !byHint.isEmpty()) {
                return byHint;
            }
        }
        if (navId != null && !navId.isEmpty()) {
            return navId;
        }
        String viewing = RokBotBootstrap.getViewingAgentId();
        if (viewing != null && !viewing.isEmpty()) {
            return viewing;
        }
        return RokBotBootstrap.getLastAgentId();
    }

    private static String extractAskHintName(CharSequence hintCs) {
        if (hintCs == null) return null;
        String hint = hintCs.toString().trim();
        if (hint.isEmpty()) return null;
        if (hint.startsWith("向 ") && hint.endsWith(" 提问") && hint.length() > 5) {
            return hint.substring(2, hint.length() - 3).trim();
        }
        if ((hint.startsWith("Ask ") || hint.startsWith("ask ")) && hint.length() > 4) {
            return hint.substring(4).trim();
        }
        return null;
    }

    private static List<ComposerPlusSheet.BotOption> filterBots(
            List<ComposerPlusSheet.BotOption> all, String query) {
        if (all == null || all.isEmpty()) return java.util.Collections.emptyList();
        String q = query != null ? query.trim().toLowerCase() : "";
        if (q.isEmpty()) return all;
        List<ComposerPlusSheet.BotOption> out = new ArrayList<>();
        for (ComposerPlusSheet.BotOption bot : all) {
            if (bot == null) continue;
            if (bot.isEveryone) {
                if ("everyone".contains(q) || "all".contains(q) || "所有人".contains(q)) {
                    out.add(bot);
                }
                continue;
            }
            if ((bot.name != null && bot.name.toLowerCase().contains(q))
                    || (bot.id != null && bot.id.toLowerCase().contains(q))) {
                out.add(bot);
            }
        }
        return out;
    }

    private static int findActiveTriggerAt(Spanned spanned, String text, int caret) {
        if (caret <= 0 || caret > text.length()) return -1;
        for (int i = caret - 1; i >= 0; i--) {
            char c = text.charAt(i);
            if (isAtChar(c)) {
                if (i > 0 && !Character.isWhitespace(text.charAt(i - 1)) && text.charAt(i - 1) != '\u200B') {
                    return -1;
                }
                if (caret - i - 1 > 24) return -1;
                MentionMarkerSpan[] markers = spanned.getSpans(i, Math.min(text.length(), i + 1), MentionMarkerSpan.class);
                if (markers != null && markers.length > 0) return -1;
                return i;
            }
            if (Character.isWhitespace(c)) return -1;
        }
        return -1;
    }

    private static List<ComposerPlusSheet.PluginOption> filterPlugins(
            Context ctx, List<ComposerPlusSheet.PluginOption> all, String query) {
        String q = query != null ? query.trim().toLowerCase() : "";
        if (q.isEmpty()) return all;
        List<ComposerPlusSheet.PluginOption> out = new ArrayList<>();
        for (ComposerPlusSheet.PluginOption opt : all) {
            String title = ComposerPlusSheet.resolveDisplayName(ctx, opt).toLowerCase();
            if (title.contains(q)
                    || opt.id.toLowerCase().contains(q)
                    || opt.titleZh.toLowerCase().contains(q)
                    || opt.titleEn.toLowerCase().contains(q)) {
                out.add(opt);
            }
        }
        return out;
    }

    static void insertCleanMention(Activity activity, EditText composer,
                                   ComposerPlusSheet.PluginOption option, String displayName) {
        if (activity == null || composer == null || option == null) return;
        attach(activity, composer);

        String label = (displayName != null && !displayName.trim().isEmpty())
                ? displayName.trim()
                : ComposerPlusSheet.resolveDisplayName(activity, option);
        if (label.isEmpty()) label = option.id;

        CharSequence curCs = composer.getText();
        String cur = curCs != null ? curCs.toString() : "";
        String token = "@" + label + " ";
        String sep = (!cur.isEmpty() && !Character.isWhitespace(cur.charAt(cur.length() - 1))) ? " " : "";
        String next = cur + sep + token;

        composer.requestFocus();
        composer.setText(next);
        composer.setSelection(next.length());
        Editable ed = composer.getText();
        if (ed != null) {
            applySpans(activity, ed);
        }
    }

    static void removeMention(EditText composer, ComposerPlusSheet.PluginOption option, Context ctx) {
        if (composer == null || option == null) return;
        Editable ed = composer.getText();
        if (ed == null) return;
        String raw = ed.toString();
        List<String> candidates = candidateTokens(ctx, option);
        for (String token : candidates) {
            int idx = raw.indexOf(token);
            if (idx >= 0) {
                int end = idx + token.length();
                if (end < raw.length() && raw.charAt(end) == ' ') end++;
                else if (idx > 0 && raw.charAt(idx - 1) == ' ') idx--;
                ed.delete(idx, end);
                break;
            }
        }
        applySpans(ctx, ed);
    }

    static ComposerPlusSheet.PluginOption findMentionAtPoint(EditText composer, float rawX, float rawY) {
        if (composer == null || !composer.isAttachedToWindow()) return null;
        CharSequence cs = composer.getText();
        if (!(cs instanceof Spanned) || cs.length() == 0) return null;
        Spanned spanned = (Spanned) cs;
        MentionMarkerSpan[] markers = spanned.getSpans(0, spanned.length(), MentionMarkerSpan.class);
        if (markers == null || markers.length == 0) return null;

        Layout layout = composer.getLayout();
        if (layout == null) return null;

        int[] loc = new int[2];
        composer.getLocationOnScreen(loc);
        if (rawX < loc[0] || rawX > loc[0] + composer.getWidth()
                || rawY < loc[1] || rawY > loc[1] + composer.getHeight()) {
            return null;
        }

        float localX = rawX - loc[0] - composer.getTotalPaddingLeft() + composer.getScrollX();
        float localY = rawY - loc[1] - composer.getTotalPaddingTop() + composer.getScrollY();
        float padPx = UiChrome.dp(composer.getContext(), 5);

        for (MentionMarkerSpan marker : markers) {
            int spanStart = spanned.getSpanStart(marker);
            int spanEnd = spanned.getSpanEnd(marker);
            if (spanStart < 0 || spanEnd <= spanStart) continue;

            int lineStart = layout.getLineForOffset(spanStart);
            int lineEnd = layout.getLineForOffset(Math.max(spanStart, spanEnd - 1));
            for (int line = lineStart; line <= lineEnd; line++) {
                float top = layout.getLineTop(line) - padPx;
                float bottom = layout.getLineBottom(line) + padPx;
                if (localY < top || localY > bottom) continue;

                int segStart = (line == lineStart) ? spanStart : layout.getLineStart(line);
                int segEnd = (line == lineEnd) ? spanEnd : layout.getLineEnd(line);
                float x1 = layout.getPrimaryHorizontal(segStart);
                float x2 = (segEnd >= layout.getText().length())
                        ? layout.getLineRight(line)
                        : layout.getPrimaryHorizontal(segEnd);
                float left = Math.min(x1, x2) - padPx;
                float right = Math.max(x1, x2) + padPx;
                if (localX >= left && localX <= right) {
                    return marker.option;
                }
            }
        }
        return null;
    }

    static void applySpans(Context ctx, Editable editable) {
        if (ctx == null || editable == null) return;
        List<Object> prev = sAppliedSpans.get(editable);
        if (prev != null) {
            for (Object sp : prev) {
                editable.removeSpan(sp);
            }
            prev.clear();
        }
        String text = editable.toString();
        if (!text.contains("@")) return;

        List<ComposerPlusSheet.PluginOption> options = ComposerPlusSheet.getCachedOptions();
        if (options == null || options.isEmpty()) return;

        Map<String, ComposerPlusSheet.PluginOption> tokenMap = new LinkedHashMap<>();
        List<String> orderedTokens = new ArrayList<>();
        for (ComposerPlusSheet.PluginOption opt : options) {
            for (String tok : candidateTokens(ctx, opt)) {
                if (!tokenMap.containsKey(tok)) {
                    tokenMap.put(tok, opt);
                    orderedTokens.add(tok);
                }
            }
        }
        orderedTokens.sort((a, b) -> Integer.compare(b.length(), a.length()));

        List<Object> created = prev != null ? prev : new ArrayList<>();
        int linkColor = UiChrome.palette(ctx).blueAccent;
        boolean[] occupied = new boolean[text.length()];

        for (String token : orderedTokens) {
            ComposerPlusSheet.PluginOption opt = tokenMap.get(token);
            int from = 0;
            while (from < text.length()) {
                int idx = text.indexOf(token, from);
                if (idx < 0) break;
                int end = idx + token.length();
                from = end;
                if (!isBoundaryEnd(text, end)) continue;
                boolean overlaps = false;
                for (int k = idx; k < end; k++) {
                    if (occupied[k]) { overlaps = true; break; }
                }
                if (overlaps) continue;
                for (int k = idx; k < end; k++) occupied[k] = true;

                MentionMarkerSpan marker = new MentionMarkerSpan(opt, token);
                ForegroundColorSpan fg = new ForegroundColorSpan(linkColor);
                StyleSpan bold = new StyleSpan(Typeface.BOLD);

                editable.setSpan(marker, idx, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                editable.setSpan(fg, idx, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                editable.setSpan(bold, idx, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                created.add(marker);
                created.add(fg);
                created.add(bold);
            }
        }
        if (!created.isEmpty()) {
            sAppliedSpans.put(editable, created);
        }
    }

    private static List<String> candidateTokens(Context ctx, ComposerPlusSheet.PluginOption opt) {
        List<String> out = new ArrayList<>(4);
        String primary = ComposerPlusSheet.resolveDisplayName(ctx, opt);
        if (!primary.isEmpty()) out.add("@" + primary);
        if (!opt.titleZh.isEmpty()) out.add("@" + opt.titleZh);
        if (!opt.titleEn.isEmpty()) out.add("@" + opt.titleEn);
        if (!opt.id.isEmpty()) out.add("@" + opt.id);
        return out;
    }

    private static boolean isBoundaryEnd(String text, int end) {
        if (end >= text.length()) return true;
        char c = text.charAt(end);
        return Character.isWhitespace(c) || c == ',' || c == '，' || c == '.' || c == '。'
                || c == ';' || c == '；' || c == '!' || c == '?' || c == ')' || c == '）';
    }
}
