package dev.rokbot.nativeapp;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

public class LibraryActivity extends Activity {
    public static final String EXTRA_AGENT_ID = "agentId";
    public static final String EXTRA_AGENT_NAME = "agentName";
    private static final int REQ_PICK_LIB_FILE = 601;
    private static final int REQ_SAVE_LIB_FILE = 602;

    private static final String TAB_ALL = "all";
    private static final String TAB_CANVASES = "canvases";
    private static final String TAB_FILES = "files";
    private static final String TAB_MEDIA = "media";
    private static final String TAB_PINNED = "pinned";

    private String mAgentId;
    private String mAgentName;
    private EditText mSearchInput;
    private LinearLayout mTabRow;
    private LinearLayout mListContainer;
    private TextView mFilesHeading;
    private TextView mStatus;
    private CanvasLibrarySection mCanvases;

    private String mActiveTab = TAB_ALL;
    private String mSearchQuery = "";
    private final List<JSONObject> mAllFiles = new ArrayList<>();
    private long mTotalBytes = 0L;
    private final Set<String> mPinnedTargetIds = new HashSet<>();
    private String mLastError = null;

    private byte[] mPendingSaveBytes;
    private String mPendingSaveName;
    private final Handler mMain = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        mAgentId = getIntent().getStringExtra(EXTRA_AGENT_ID);
        if (mAgentId == null || mAgentId.isEmpty()) mAgentId = "agent-default";
        mAgentName = getIntent().getStringExtra(EXTRA_AGENT_NAME);
        if (mAgentName == null || mAgentName.isEmpty()) mAgentName = mAgentId;

        buildUi();
        reload();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Back from a canvas or its share sheet: visibility or the list may have changed.
        if (mCanvases != null) mCanvases.reload();
    }

    private void buildUi() {
        UiChrome.Palette p = UiChrome.palette(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(p.bgPaper);
        root.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 10), UiChrome.dp(this, 16), UiChrome.dp(this, 16));

        TextView addText = makeSmallPill(Localize.t(this, "+文本", "+Text"), false, p, v -> showAddTextDialog());
        addText.setContentDescription("library_add_text_button");

        TextView addFile = makeSmallPill(Localize.t(this, "+文件", "+File"), true, p, v -> {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType("*/*");
            try {
                startActivityForResult(i, REQ_PICK_LIB_FILE);
            } catch (Throwable t) {
                Toast.makeText(this, Localize.t(this, "无法打开文件选择器: ", "Couldn't open file picker: ") + t.getMessage(), Toast.LENGTH_LONG).show();
            }
        });
        addFile.setContentDescription("library_add_file_button");

        root.addView(UiChrome.makeHeaderBar(this,
                Localize.t(this, "资料库: ", "Library: ") + mAgentName,
                p, v -> finish(), addText, addFile));

        // Search input
        mSearchInput = new EditText(this);
        UiChrome.styleEditText(mSearchInput, p, this);
        mSearchInput.setSingleLine(true);
        mSearchInput.setHint(Localize.t(this, "搜索文件或类型…", "Search files or types…"));
        mSearchInput.setContentDescription("library_search_input");
        LinearLayout.LayoutParams searchLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        searchLp.topMargin = UiChrome.dp(this, 6);
        searchLp.bottomMargin = UiChrome.dp(this, 8);
        mSearchInput.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                mSearchQuery = s != null ? s.toString().trim().toLowerCase(Locale.US) : "";
                renderFilteredContent();
            }
        });
        root.addView(mSearchInput, searchLp);

        // Filter tabs
        HorizontalScrollView tabScroll = new HorizontalScrollView(this);
        tabScroll.setHorizontalScrollBarEnabled(false);
        mTabRow = new LinearLayout(this);
        mTabRow.setOrientation(LinearLayout.HORIZONTAL);
        tabScroll.addView(mTabRow);
        LinearLayout.LayoutParams tabLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tabLp.bottomMargin = UiChrome.dp(this, 8);
        root.addView(tabScroll, tabLp);
        renderTabs(p);

        // The Bot's canvases come first (official Library: 页面, then files), then its files.
        ScrollView scroll = new ScrollView(this);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        mCanvases = new CanvasLibrarySection(this, mAgentId);
        content.addView(mCanvases.view);

        mFilesHeading = new TextView(this);
        mFilesHeading.setText(Localize.t(this, "文件", "Files"));
        mFilesHeading.setTextColor(p.textPrimary);
        mFilesHeading.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        mFilesHeading.setTypeface(Typeface.DEFAULT_BOLD);
        mFilesHeading.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 14), 0, UiChrome.dp(this, 2));
        content.addView(mFilesHeading);

        mStatus = new TextView(this);
        mStatus.setText(Localize.t(this, "正在加载资料库…", "Loading library…"));
        mStatus.setTextColor(p.textSecondary);
        mStatus.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        mStatus.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 4), UiChrome.dp(this, 10));
        content.addView(mStatus);

        mListContainer = new LinearLayout(this);
        mListContainer.setOrientation(LinearLayout.VERTICAL);
        content.addView(mListContainer);
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);
        UiChrome.applyRootInsets(this, root);
    }

    private void renderTabs(UiChrome.Palette p) {
        if (mTabRow == null) return;
        mTabRow.removeAllViews();
        String[][] tabs = new String[][] {
                { TAB_ALL, Localize.t(this, "全部", "All") },
                { TAB_CANVASES, Localize.t(this, "页面", "Canvases") },
                { TAB_FILES, Localize.t(this, "文件", "Files") },
                { TAB_MEDIA, Localize.t(this, "媒体", "Media") },
                { TAB_PINNED, Localize.t(this, "已置顶", "Pinned") }
        };
        for (int i = 0; i < tabs.length; i++) {
            final String key = tabs[i][0];
            boolean active = key.equals(mActiveTab);
            TextView chip = makeSmallPill(tabs[i][1], active, p, v -> {
                if (!key.equals(mActiveTab)) {
                    mActiveTab = key;
                    renderTabs(UiChrome.palette(this));
                    renderFilteredContent();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            if (i > 0) lp.leftMargin = UiChrome.dp(this, 8);
            mTabRow.addView(chip, lp);
        }
    }

    private TextView makeSmallPill(String label, boolean primary, UiChrome.Palette p, View.OnClickListener listener) {
        TextView tv = UiChrome.makePillButton(this, label, primary, p, listener);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tv.setPadding(UiChrome.dp(this, 12), UiChrome.dp(this, 7), UiChrome.dp(this, 12), UiChrome.dp(this, 7));
        return tv;
    }

    private void reload() {
        mLastError = null;
        mStatus.setText(Localize.t(this, "正在加载…", "Loading…"));
        if (mCanvases != null) mCanvases.reload();
        new Thread(() -> {
            try {
                JSONObject res = HostApiClient.listLibraryFiles(this, mAgentId);
                JSONArray files = res.optJSONArray("files");
                long totalBytes = res.optLong("totalBytes", 0);
                List<JSONObject> parsed = new ArrayList<>();
                if (files != null) {
                    for (int i = 0; i < files.length(); i++) {
                        JSONObject f = files.optJSONObject(i);
                        if (f != null) parsed.add(f);
                    }
                }
                Set<String> pins = fetchLibraryPinsSafe();
                mMain.post(() -> {
                    if (isFinishing()) return;
                    mAllFiles.clear();
                    mAllFiles.addAll(parsed);
                    mTotalBytes = totalBytes;
                    mPinnedTargetIds.clear();
                    mPinnedTargetIds.addAll(pins);
                    mLastError = null;
                    renderFilteredContent();
                });
            } catch (Throwable t) {
                mMain.post(() -> {
                    if (isFinishing()) return;
                    String msg = Localize.t(this, "加载失败: ", "Couldn't load library: ") + t.getMessage();
                    mLastError = msg;
                    mStatus.setText(msg);
                    Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
                    renderFilteredContent();
                });
            }
        }).start();
    }

    private Set<String> fetchLibraryPinsSafe() {
        Set<String> out = new HashSet<>();
        try {
            String server = HostApiClient.resolveServer(this);
            String token = Storage.getToken(this);
            if (server == null || server.isEmpty() || token == null || token.isEmpty()) return out;
            String q = URLEncoder.encode(mAgentId, StandardCharsets.UTF_8.name());
            HostApiClient.HttpResult hr = HostApiClient.rawRequest(
                    server + "/local/library/pins?agentId=" + q,
                    "GET", token, null, null, 8000, 12000, AppContextHolder.isForeground());
            if (hr.code >= 200 && hr.code < 300) {
                String body = hr.body != null ? new String(hr.body, StandardCharsets.UTF_8) : "";
                if (body != null && !body.isEmpty()) {
                    JSONArray arr = null;
                    if (body.trim().startsWith("[")) {
                        arr = new JSONArray(body);
                    } else {
                        JSONObject obj = new JSONObject(body);
                        arr = obj.optJSONArray("pins");
                        if (arr == null) arr = obj.optJSONArray("items");
                    }
                    if (arr != null) {
                        for (int i = 0; i < arr.length(); i++) {
                            JSONObject pin = arr.optJSONObject(i);
                            if (pin == null) continue;
                            String tid = UiChrome.jsonStr(pin, "targetId");
                            if (!tid.isEmpty()) out.add(tid);
                        }
                    }
                }
            }
        } catch (Throwable ignored) {}
        return out;
    }

    private void togglePin(String fileName, long sizeBytes) {
        final boolean nextPinned = !mPinnedTargetIds.contains(fileName);
        if (nextPinned) mPinnedTargetIds.add(fileName);
        else mPinnedTargetIds.remove(fileName);
        renderFilteredContent();

        new Thread(() -> {
            try {
                String server = HostApiClient.resolveServer(this);
                String token = Storage.getToken(this);
                if (server == null || token == null) {
                    throw new IllegalStateException(Localize.t(this, "未连接 Host", "Not connected to Host"));
                }
                JSONObject payload = new JSONObject();
                payload.put("agentId", mAgentId);
                payload.put("targetKind", "file");
                payload.put("targetId", fileName);
                payload.put("pinned", nextPinned);
                payload.put("title", fileName);
                payload.put("subtitle", formatBytes(sizeBytes));
                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                HostApiClient.HttpResult hr = HostApiClient.rawRequest(
                        server + "/local/library/pins",
                        "PUT", token, bytes, "application/json", 8000, 12000, AppContextHolder.isForeground());
                if (hr.code < 200 || hr.code >= 300) {
                    throw new HostApiClient.ApiException(hr.code, "HTTP " + hr.code);
                }
                mMain.post(() -> {
                    if (isFinishing()) return;
                    Toast.makeText(this,
                            nextPinned ? Localize.t(this, "已置顶", "Pinned") : Localize.t(this, "已取消置顶", "Unpinned"),
                            Toast.LENGTH_SHORT).show();
                });
            } catch (Throwable t) {
                mMain.post(() -> {
                    if (isFinishing()) return;
                    // Rollback optimistic pin
                    if (nextPinned) mPinnedTargetIds.remove(fileName);
                    else mPinnedTargetIds.add(fileName);
                    renderFilteredContent();
                    Toast.makeText(this, Localize.t(this, "置顶更新失败: ", "Pin update failed: ") + t.getMessage(), Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private boolean isMediaFile(String name, String contentType) {
        if (contentType != null && (contentType.startsWith("image/") || contentType.startsWith("video/") || contentType.startsWith("audio/"))) {
            return true;
        }
        String low = name != null ? name.toLowerCase(Locale.US) : "";
        return low.endsWith(".png") || low.endsWith(".jpg") || low.endsWith(".jpeg") || low.endsWith(".webp")
                || low.endsWith(".gif") || low.endsWith(".mp4") || low.endsWith(".mov") || low.endsWith(".mp3")
                || low.endsWith(".wav") || low.endsWith(".m4a");
    }

    private void renderFilteredContent() {
        UiChrome.Palette p = UiChrome.palette(this);
        boolean showCanvases = TAB_ALL.equals(mActiveTab) || TAB_CANVASES.equals(mActiveTab);
        boolean showFiles = !TAB_CANVASES.equals(mActiveTab);
        if (mCanvases != null && mCanvases.view != null) {
            mCanvases.view.setVisibility(showCanvases ? View.VISIBLE : View.GONE);
        }
        if (mFilesHeading != null) {
            mFilesHeading.setVisibility(showFiles ? View.VISIBLE : View.GONE);
        }
        if (mStatus != null) {
            mStatus.setVisibility(showFiles ? View.VISIBLE : View.GONE);
        }
        mListContainer.removeAllViews();
        if (!showFiles) return;

        if (mLastError != null && mAllFiles.isEmpty()) {
            mListContainer.addView(UiChrome.makeErrorRetryCard(
                    this,
                    mLastError,
                    Localize.t(this, "重试", "Retry"),
                    p,
                    v -> reload()));
            return;
        }

        List<JSONObject> pinnedList = new ArrayList<>();
        List<JSONObject> normalList = new ArrayList<>();
        for (JSONObject f : mAllFiles) {
            String name = UiChrome.jsonStr(f, "name", "file");
            String ctype = UiChrome.jsonStr(f, "contentType", "application/octet-stream");
            boolean pinned = mPinnedTargetIds.contains(name);

            if (TAB_MEDIA.equals(mActiveTab) && !isMediaFile(name, ctype)) continue;
            if (TAB_PINNED.equals(mActiveTab) && !pinned) continue;
            if (!mSearchQuery.isEmpty()
                    && !name.toLowerCase(Locale.US).contains(mSearchQuery)
                    && !ctype.toLowerCase(Locale.US).contains(mSearchQuery)) {
                continue;
            }
            if (pinned) pinnedList.add(f);
            else normalList.add(f);
        }

        List<JSONObject> display = new ArrayList<>(pinnedList.size() + normalList.size());
        display.addAll(pinnedList);
        display.addAll(normalList);

        if (mAllFiles.isEmpty()) {
            mStatus.setText(Localize.t(this, "资料库为空 (0 B)", "No files in library (0 B)"));
            return;
        }
        if (display.isEmpty()) {
            mStatus.setText(Localize.t(this, "当前筛选下无匹配文件", "No files match this filter"));
            return;
        }
        mStatus.setText(Localize.t(this,
                display.size() + " / " + mAllFiles.size() + " 个文件 · " + formatBytes(mTotalBytes),
                display.size() + " of " + mAllFiles.size() + " file(s) • " + formatBytes(mTotalBytes)));
        for (JSONObject f : display) {
            addFileRow(f);
        }
    }

    private void addFileRow(JSONObject f) {
        UiChrome.Palette p = UiChrome.palette(this);
        String name = UiChrome.jsonStr(f, "name", "file");
        long size = f.optLong("sizeBytes", f.optLong("size", 0));
        String ctype = UiChrome.jsonStr(f, "contentType", "application/octet-stream");
        boolean pinned = mPinnedTargetIds.contains(name);

        LinearLayout row = UiChrome.makeCard(this, p);
        row.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rlp.bottomMargin = UiChrome.dp(this, 10);
        row.setLayoutParams(rlp);

        LinearLayout topLine = new LinearLayout(this);
        topLine.setOrientation(LinearLayout.HORIZONTAL);
        topLine.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout info = new LinearLayout(this);
        info.setOrientation(LinearLayout.VERTICAL);
        info.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        TextView nameTv = new TextView(this);
        nameTv.setText(pinned ? ("\u2605 " + name) : name);
        nameTv.setTextColor(p.textPrimary);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        nameTv.setTypeface(Typeface.DEFAULT_BOLD);
        nameTv.setSingleLine(true);
        nameTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        info.addView(nameTv);

        TextView metaTv = new TextView(this);
        metaTv.setText(formatBytes(size) + " • " + ctype);
        metaTv.setTextColor(p.textSecondary);
        metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        metaTv.setPadding(0, UiChrome.dp(this, 2), 0, 0);
        info.addView(metaTv);

        topLine.addView(info);
        row.addView(topLine);

        LinearLayout actions = new LinearLayout(this);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        actLp.topMargin = UiChrome.dp(this, 10);

        TextView pinBtn = makeSmallPill(
                pinned ? Localize.t(this, "取消置顶", "Unpin") : Localize.t(this, "置顶", "Pin"),
                pinned,
                p,
                v -> togglePin(name, size));
        actions.addView(pinBtn);

        TextView openBtn = makeSmallPill(Localize.t(this, "打开", "Open"), false, p, v -> downloadAndPreview(name, ctype));
        LinearLayout.LayoutParams olp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        olp.leftMargin = UiChrome.dp(this, 6);
        openBtn.setLayoutParams(olp);
        actions.addView(openBtn);

        TextView delBtn = makeSmallPill(Localize.t(this, "删除", "Del"), false, p, v -> confirmDeleteLibraryFile(name));
        delBtn.setTextColor(p.danger);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dlp.leftMargin = UiChrome.dp(this, 6);
        delBtn.setLayoutParams(dlp);
        actions.addView(delBtn);

        row.addView(actions, actLp);
        mListContainer.addView(row);
    }

    private void downloadAndPreview(String name, String contentType) {
        mStatus.setText(Localize.t(this, "正在下载 ", "Downloading ") + name + "…");
        new Thread(() -> {
            try {
                byte[] bytes = HostApiClient.downloadLibraryFile(this, mAgentId, name);
                mMain.post(() -> {
                    mStatus.setText(Localize.t(this, "已加载 ", "Loaded ") + name);
                    showPreviewDialog(name, contentType, bytes);
                });
            } catch (Throwable t) {
                mMain.post(() -> {
                    mStatus.setText(Localize.t(this, "下载失败: ", "Download failed: ") + t.getMessage());
                    Toast.makeText(this,
                            Localize.t(this, "下载失败: ", "Download failed: ") + t.getMessage(), Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private static Bitmap decodeSampledPreview(byte[] bytes, int maxEdge) {
        if (bytes == null || bytes.length == 0) return null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
            int sample = 1;
            while ((bounds.outWidth / sample > maxEdge || bounds.outHeight / sample > maxEdge)
                    && (bounds.outWidth / (sample * 2)) >= 1
                    && (bounds.outHeight / (sample * 2)) >= 1) {
                sample *= 2;
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = sample;
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, opts);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void showPreviewDialog(String name, String contentType, byte[] bytes) {
        UiChrome.Palette p = UiChrome.palette(this);
        AlertDialog.Builder b = new AlertDialog.Builder(this).setTitle(name);
        String lower = name.toLowerCase(Locale.US);
        if (contentType.startsWith("image/") || lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".webp")) {
            Bitmap bmp = decodeSampledPreview(bytes, 2048);
            if (bmp != null) {
                ImageView iv = new ImageView(this);
                iv.setImageBitmap(bmp);
                iv.setAdjustViewBounds(true);
                b.setView(iv);
            } else {
                b.setMessage(Localize.t(this, "图片文件 (", "Binary image (") + formatBytes(bytes.length) + ")");
            }
        } else if (contentType.startsWith("text/") || lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".json") || lower.endsWith(".csv")) {
            ScrollView sv = new ScrollView(this);
            TextView tv = new TextView(this);
            tv.setText(new String(bytes, StandardCharsets.UTF_8));
            tv.setTextColor(p.textPrimary);
            tv.setTextIsSelectable(true);
            tv.setPadding(UiChrome.dp(this, 16), UiChrome.dp(this, 12), UiChrome.dp(this, 16), UiChrome.dp(this, 12));
            sv.addView(tv);
            b.setView(sv);
        } else {
            b.setMessage(Localize.t(this, "文件大小: ", "Binary file: ") + formatBytes(bytes.length) + " (" + contentType + ")");
        }
        b.setPositiveButton(Localize.t(this, "保存到设备", "Save Copy"), (d, w) -> {
            mPendingSaveBytes = bytes;
            mPendingSaveName = name;
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(contentType);
            intent.putExtra(Intent.EXTRA_TITLE, name);
            try {
                startActivityForResult(intent, REQ_SAVE_LIB_FILE);
            } catch (Throwable t) {
                mPendingSaveBytes = null;
                Toast.makeText(this, Localize.t(this, "无法打开保存位置: ", "Couldn't open save picker: ") + t.getMessage(), Toast.LENGTH_LONG).show();
            }
        });
        b.setNegativeButton(Localize.t(this, "关闭", "Close"), null);
        AlertDialog dialog = b.show();
        UiChrome.styleAlertDialog(dialog, this);
    }

    private void confirmDeleteLibraryFile(String name) {
        RokBotSheet.showConfirm(
                this,
                Localize.t(this, "删除文件？", "Delete file?"),
                Localize.t(this, "将从资料库永久删除「" + name + "」。", "\"" + name + "\" will be permanently removed from the Library."),
                Localize.t(this, "删除", "Delete"),
                true,
                () -> deleteLibraryFile(name));
    }

    private void deleteLibraryFile(String name) {
        mStatus.setText(Localize.t(this, "正在删除 ", "Deleting ") + name + "…");
        new Thread(() -> {
            try {
                HostApiClient.deleteLibraryFile(this, mAgentId, name);
                mMain.post(() -> {
                    if (isFinishing()) return;
                    Toast.makeText(this, Localize.t(this, "已删除 ", "Deleted ") + name, Toast.LENGTH_SHORT).show();
                    reload();
                });
            } catch (Throwable t) {
                mMain.post(() -> {
                    if (isFinishing()) return;
                    String msg = Localize.t(this, "删除失败: ", "Delete failed: ") + t.getMessage();
                    mStatus.setText(msg);
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    private void showAddTextDialog() {
        UiChrome.Palette p = UiChrome.palette(this);
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(UiChrome.dp(this, 20), UiChrome.dp(this, 10), UiChrome.dp(this, 20), UiChrome.dp(this, 10));

        EditText nameEt = new EditText(this);
        UiChrome.styleEditText(nameEt, p, this);
        nameEt.setSingleLine(true);
        nameEt.setHint("notes.txt");
        LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        nlp.bottomMargin = UiChrome.dp(this, 10);
        form.addView(nameEt, nlp);

        EditText bodyEt = new EditText(this);
        UiChrome.styleEditText(bodyEt, p, this);
        bodyEt.setHint(Localize.t(this, "文本内容...", "Text content..."));
        bodyEt.setMinLines(4);
        bodyEt.setGravity(Gravity.TOP | Gravity.START);
        form.addView(bodyEt, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle(Localize.t(this, "添加文本笔记", "Add Text Note"))
            .setView(form)
            .setPositiveButton(Localize.t(this, "上传", "Upload"), (d, w) -> {
                String fname = nameEt.getText().toString().trim();
                if (fname.isEmpty()) fname = "note-" + System.currentTimeMillis() + ".txt";
                byte[] bytes = bodyEt.getText().toString().getBytes(StandardCharsets.UTF_8);
                uploadBytes(fname, "text/plain", bytes);
            })
            .setNegativeButton(Localize.t(this, "取消", "Cancel"), null)
            .show();
        UiChrome.styleAlertDialog(dialog, this);
    }

    private void uploadBytes(String fileName, String contentType, byte[] data) {
        mStatus.setText(Localize.t(this, "正在上传 ", "Uploading ") + fileName + "…");
        new Thread(() -> {
            try {
                HostApiClient.uploadLibraryFile(this, mAgentId, fileName, contentType, data);
                mMain.post(() -> {
                    Toast.makeText(this, Localize.t(this, "已上传 ", "Uploaded ") + fileName, Toast.LENGTH_SHORT).show();
                    reload();
                });
            } catch (Throwable t) {
                mMain.post(() -> {
                    mStatus.setText(Localize.t(this, "上传失败: ", "Upload failed: ") + t.getMessage());
                    Toast.makeText(this, Localize.t(this, "上传失败: ", "Upload failed: ") + t.getMessage(), Toast.LENGTH_LONG).show();
                });
            }
        }).start();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (requestCode == REQ_PICK_LIB_FILE) {
            new Thread(() -> {
                try (InputStream is = getContentResolver().openInputStream(uri)) {
                    if (is == null) throw new java.io.IOException(Localize.t(this, "无法打开所选文件", "Couldn't open the selected file"));
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    long total = 0;
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        total += n;
                        if (total > HostApiClient.LIBRARY_FILE_LIMIT) {
                            throw new HostApiClient.ApiException(413, Localize.t(this,
                                    "文件大小超过 20 MB 上限。",
                                    "File exceeds the 20 MB limit."));
                        }
                        baos.write(buf, 0, n);
                    }
                    String name = queryFilename(uri);
                    String mime = getContentResolver().getType(uri);
                    if (mime == null) mime = "application/octet-stream";
                    uploadBytes(name, mime, baos.toByteArray());
                } catch (Throwable t) {
                    mMain.post(() -> Toast.makeText(this, Localize.t(this, "读取文件失败: ", "Read failed: ") + t.getMessage(), Toast.LENGTH_LONG).show());
                }
            }).start();
        } else if (requestCode == REQ_SAVE_LIB_FILE && mPendingSaveBytes != null) {
            byte[] outBytes = mPendingSaveBytes;
            String outName = mPendingSaveName;
            mPendingSaveBytes = null;
            new Thread(() -> {
                try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                    if (os == null) throw new java.io.IOException(Localize.t(this, "无法写入目标位置", "Couldn't write to destination"));
                    os.write(outBytes);
                    mMain.post(() -> Toast.makeText(this, Localize.t(this, "已保存 ", "Saved ") + outName, Toast.LENGTH_SHORT).show());
                } catch (Throwable t) {
                    mMain.post(() -> Toast.makeText(this, Localize.t(this, "保存失败: ", "Save failed: ") + t.getMessage(), Toast.LENGTH_LONG).show());
                }
            }).start();
        }
    }

    private String queryFilename(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String n = c.getString(idx);
                    if (n != null && !n.isEmpty()) return n;
                }
            }
        } catch (Throwable ignored) {}
        String last = uri.getLastPathSegment();
        return last != null ? last : "file.bin";
    }

    private String formatBytes(long b) {
        if (b < 1024) return b + " B";
        if (b < 1024 * 1024) return String.format(Locale.US, "%.1f KB", b / 1024.0);
        return String.format(Locale.US, "%.2f MB", b / (1024.0 * 1024.0));
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
