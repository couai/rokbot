package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Context;
import android.graphics.Typeface;
import android.text.Editable;
import android.text.Layout;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.style.ForegroundColorSpan;
import android.text.style.StyleSpan;
import android.widget.EditText;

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

    private static final int TAG_WATCHER = 0x726f6b61;
    private static final WeakHashMap<Editable, List<Object>> sAppliedSpans = new WeakHashMap<>();

    private ComposerPluginMentions() {}

    static void attach(Activity activity, EditText editText) {
        if (activity == null || editText == null) return;
        if (!Boolean.TRUE.equals(editText.getTag(TAG_WATCHER))) {
            editText.setTag(TAG_WATCHER, Boolean.TRUE);
            final boolean[] reapplying = new boolean[1];
            editText.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
                @Override
                public void afterTextChanged(Editable s) {
                    if (reapplying[0] || s == null) return;
                    reapplying[0] = true;
                    try {
                        applySpans(activity, s);
                    } finally {
                        reapplying[0] = false;
                    }
                }
            });
        }
        Editable ed = editText.getText();
        if (ed != null) {
            applySpans(activity, ed);
        }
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
