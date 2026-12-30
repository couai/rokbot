package dev.rokbot.nativeapp;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;

/**
 * "个人资料 / Profile" (tap on the settings account row or the sidebar identity): avatar and
 * display name stored on the paired Host. Appearance & language are the official settings rows and
 * the incremental update lives on the "应用更新" page (UpdateActivity).
 */
public class ProfileActivity extends Activity {
    static final String TITLE_ZH = "个人资料";
    static final String TITLE_EN = "Profile";
    private static final int REQ_PICK_AVATAR = 701;
    private ImageView mAvatar;
    private EditText mNameInput;
    private TextView mStatus;
    private String mAvatarDataUrl = null;
    private final Handler mMain = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        UiChrome.applyThemeBeforeCreate(this);
        UiChrome.prepareWindow(this);
        super.onCreate(savedInstanceState);
        buildUi();
        load();
    }

    private void buildUi() {
        UiChrome.Palette p = UiChrome.palette(this);
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(p.bgPaper);
        scroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(UiChrome.dp(this, 18), UiChrome.dp(this, 12), UiChrome.dp(this, 18), UiChrome.dp(this, 24));
        scroll.addView(root);

        root.addView(UiChrome.makeHeaderBar(this, Localize.t(this, TITLE_ZH, TITLE_EN), p, v -> finish()));

        LinearLayout card = UiChrome.makeCard(this, p);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        clp.topMargin = UiChrome.dp(this, 10);
        card.setLayoutParams(clp);

        int avPx = UiChrome.dp(this, 84);
        String initialName = Storage.getAccountDisplayName(this);
        if (initialName == null || initialName.trim().isEmpty()) initialName = "RokBot User";
        String rawColorKey = Storage.getDeviceId(this);
        final String avatarColorKey = (rawColorKey == null || rawColorKey.trim().isEmpty()) ? "user" : rawColorKey;
        mAvatar = new ImageView(this);
        LinearLayout.LayoutParams avLp = new LinearLayout.LayoutParams(avPx, avPx);
        avLp.bottomMargin = UiChrome.dp(this, 10);
        mAvatar.setLayoutParams(avLp);
        mAvatar.setImageBitmap(UiChrome.decodeCircleAvatar(initialName, mAvatarDataUrl, avPx, avatarColorKey));
        mAvatar.setOnClickListener(v -> {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType("image/*");
            startActivityForResult(i, REQ_PICK_AVATAR);
        });
        card.addView(mAvatar);

        mStatus = new TextView(this);
        mStatus.setText(Localize.t(this, "点击头像更换图片", "Tap avatar to change"));
        mStatus.setTextColor(p.textSecondary);
        mStatus.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        mStatus.setGravity(Gravity.CENTER);
        mStatus.setPadding(0, 0, 0, UiChrome.dp(this, 12));
        card.addView(mStatus);

        mNameInput = new EditText(this);
        UiChrome.styleEditText(mNameInput, p, this);
        mNameInput.setHint(Localize.t(this, "显示名称", "Display Name"));
        mNameInput.setSingleLine(true);
        mNameInput.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        card.addView(mNameInput);

        String acctUser = Storage.getAccountUsername(this);
        String acctRole = Storage.getAccountRole(this);
        String roleText = "member".equalsIgnoreCase(acctRole)
                ? Localize.t(this, "普通用户", "Member")
                : ("admin".equalsIgnoreCase(acctRole) ? Localize.t(this, "管理员", "Admin") : "");
        String identityLine = (!acctUser.isEmpty() && !roleText.isEmpty())
                ? ("@" + acctUser + " · " + roleText)
                : (!acctUser.isEmpty() ? "@" + acctUser : roleText);
        if (!identityLine.isEmpty()) {
            TextView acctTv = new TextView(this);
            acctTv.setContentDescription("profile_account_identity");
            acctTv.setText(identityLine);
            acctTv.setTextColor(p.textSecondary);
            acctTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            acctTv.setGravity(Gravity.CENTER);
            acctTv.setPadding(0, UiChrome.dp(this, 8), 0, 0);
            card.addView(acctTv);
        }

        root.addView(card);

        addSpacing(root, 14);
        root.addView(UiChrome.makePillButton(this, Localize.t(this, "保存资料", "Save Profile"), true, p, v -> saveProfile()));

        addSpacing(root, 8);
        root.addView(UiChrome.makePillButton(this, Localize.t(this, "移除头像", "Remove Photo"), false, p, v -> {
            mAvatarDataUrl = null;
            mAvatar.setImageBitmap(UiChrome.decodeCircleAvatar(
                    mNameInput.getText().toString().trim(), null, UiChrome.dp(this, 84), avatarColorKey));
            mStatus.setText(Localize.t(this, "头像已移除（点击保存生效）", "Photo removed (tap Save Profile to apply)"));
        }));

        addSpacing(root, 8);
        TextView switchBtn = UiChrome.makePillButton(this, Localize.t(this, "切换账号", "Switch Account"), false, p, v -> {
            try {
                Intent deep = new Intent(Intent.ACTION_VIEW, Uri.parse("rokbot-local://settings/connection"));
                deep.setPackage(getPackageName());
                startActivity(deep);
            } catch (Throwable ignored) {
                Intent i = new Intent(this, PairingActivity.class);
                i.putExtra(PairingActivity.EXTRA_SHOW_SETTINGS, true);
                i.putExtra(PairingActivity.EXTRA_FROM_RN_MODAL, true);
                startActivity(i);
            }
            finish();
        });
        switchBtn.setContentDescription("switch_account_button");
        root.addView(switchBtn);

        TextView foot = new TextView(this);
        foot.setText(Localize.t(this,
                "资料保存在已配对的 Host 上，设置页账户行和侧栏会同步显示。外观、语言和应用更新在设置首页。",
                "Your profile is stored on the paired Host and shown in the settings account row and the sidebar. Appearance, language and app updates are on the main settings page."));
        foot.setTextColor(p.textMuted);
        foot.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        foot.setLineSpacing(0f, 1.15f);
        foot.setPadding(UiChrome.dp(this, 4), UiChrome.dp(this, 16), UiChrome.dp(this, 4), 0);
        root.addView(foot);

        setContentView(scroll);
        UiChrome.applyRootInsets(this, scroll);
    }

    private void load() {
        new Thread(() -> {
            try {
                JSONObject p = HostApiClient.getProfile(this);
                HostProfile.apply(this, p);
                mMain.post(() -> {
                    String name = p.isNull("displayName") ? "" : p.optString("displayName", "");
                    mNameInput.setText(name);
                    String dataUrl = p.isNull("avatarDataUrl") ? "" : p.optString("avatarDataUrl", "");
                    mAvatarDataUrl = dataUrl.startsWith("data:image/") ? dataUrl : null;
                    String colorKey = Storage.getDeviceId(this);
                    if (colorKey == null || colorKey.trim().isEmpty()) colorKey = "user";
                    mAvatar.setImageBitmap(UiChrome.decodeCircleAvatar(name, mAvatarDataUrl, UiChrome.dp(this, 84), colorKey));
                    mStatus.setText(Localize.t(this, "点击头像更换图片", "Tap avatar to change"));
                });
            } catch (Throwable t) {
                mMain.post(() -> mStatus.setText(Localize.t(this, "读取失败: ", "Could not load profile: ") + t.getMessage()));
            }
        }).start();
    }

    private void saveProfile() {
        String name = mNameInput.getText().toString().trim();
        mStatus.setText(Localize.t(this, "正在保存…", "Saving…"));
        new Thread(() -> {
            try {
                JSONObject p = HostApiClient.updateProfile(this, name, mAvatarDataUrl);
                // Persists profileCache and repaints the RN identity row/avatar immediately.
                HostProfile.apply(this, p);
                mMain.post(() -> {
                    Toast.makeText(this, Localize.t(this, "资料已更新", "Profile updated"), Toast.LENGTH_SHORT).show();
                    finish();
                });
            } catch (Throwable t) {
                mMain.post(() -> mStatus.setText(Localize.t(this, "保存失败: ", "Error: ") + t.getMessage()));
            }
        }).start();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK_AVATAR && resultCode == RESULT_OK && data != null && data.getData() != null) {
            Uri uri = data.getData();
            new Thread(() -> {
                Bitmap orig = null;
                Bitmap oriented = null;
                Bitmap cropped = null;
                Bitmap scaled = null;
                try {
                    int orientation = ExifInterface.ORIENTATION_NORMAL;
                    try (InputStream exifIn = getContentResolver().openInputStream(uri)) {
                        if (exifIn != null) {
                            orientation = new ExifInterface(exifIn).getAttributeInt(
                                    ExifInterface.TAG_ORIENTATION,
                                    ExifInterface.ORIENTATION_NORMAL
                            );
                        }
                    } catch (Throwable ignored) {}

                    BitmapFactory.Options boundsOpts = new BitmapFactory.Options();
                    boundsOpts.inJustDecodeBounds = true;
                    try (InputStream boundsIn = getContentResolver().openInputStream(uri)) {
                        if (boundsIn == null) return;
                        BitmapFactory.decodeStream(boundsIn, null, boundsOpts);
                    }
                    if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) {
                        mMain.post(() -> Toast.makeText(
                                this,
                                Localize.t(this, "无法读取此图片", "Couldn't read this photo"),
                                Toast.LENGTH_SHORT
                        ).show());
                        return;
                    }

                    int sampleSize = 1;
                    int maxDim = Math.max(boundsOpts.outWidth, boundsOpts.outHeight);
                    while (maxDim / (sampleSize * 2) >= 512) {
                        sampleSize *= 2;
                    }
                    for (int attempt = 0; attempt < 2 && orig == null; attempt++) {
                        BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
                        decodeOpts.inSampleSize = sampleSize;
                        decodeOpts.inPreferredConfig = Bitmap.Config.ARGB_8888;
                        try (InputStream decodeIn = getContentResolver().openInputStream(uri)) {
                            if (decodeIn == null) return;
                            orig = BitmapFactory.decodeStream(decodeIn, null, decodeOpts);
                        } catch (OutOfMemoryError oom) {
                            if (attempt == 1) throw oom;
                            sampleSize *= 2;
                        }
                    }
                    if (orig == null) return;

                    Matrix matrix = exifOrientationMatrix(orientation);
                    oriented = (matrix == null)
                            ? orig
                            : Bitmap.createBitmap(orig, 0, 0, orig.getWidth(), orig.getHeight(), matrix, true);
                    if (oriented != orig && !orig.isRecycled()) {
                        orig.recycle();
                        orig = null;
                    }

                    int side = Math.min(oriented.getWidth(), oriented.getHeight());
                    if (side <= 0) return;
                    int x = Math.max(0, (oriented.getWidth() - side) / 2);
                    int y = Math.max(0, (oriented.getHeight() - side) / 2);
                    cropped = (oriented.getWidth() == oriented.getHeight())
                            ? oriented
                            : Bitmap.createBitmap(oriented, x, y, side, side);
                    if (cropped != oriented && !oriented.isRecycled()) {
                        oriented.recycle();
                        oriented = null;
                    }

                    scaled = (side == 256)
                            ? cropped
                            : Bitmap.createScaledBitmap(cropped, 256, 256, true);
                    if (scaled != cropped && !cropped.isRecycled()) {
                        cropped.recycle();
                        cropped = null;
                    }

                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    scaled.compress(Bitmap.CompressFormat.JPEG, 85, baos);
                    mAvatarDataUrl = "data:image/jpeg;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                    String rawKey = Storage.getDeviceId(this);
                    final String finalColorKey = (rawKey == null || rawKey.trim().isEmpty()) ? "user" : rawKey;
                    String rawLabel = mNameInput.getText().toString().trim();
                    final String finalLabel = rawLabel.isEmpty() ? "RokBot User" : rawLabel;
                    final String avatarDataUrl = mAvatarDataUrl;
                    mMain.post(() -> mAvatar.setImageBitmap(
                            UiChrome.decodeCircleAvatar(finalLabel, avatarDataUrl, UiChrome.dp(this, 84), finalColorKey)));
                } catch (OutOfMemoryError oom) {
                    mMain.post(() -> Toast.makeText(
                            this,
                            Localize.t(this, "图片过大，内存不足，请换一张较小的图片", "Image is too large to process. Please choose a smaller photo."),
                            Toast.LENGTH_LONG
                    ).show());
                } catch (Throwable t) {
                    mMain.post(() -> Toast.makeText(
                            this,
                            Localize.t(this, "处理头像失败: ", "Failed to process avatar: ") + t.getMessage(),
                            Toast.LENGTH_SHORT
                    ).show());
                } finally {
                    if (scaled != null && !scaled.isRecycled()) scaled.recycle();
                    if (cropped != null && cropped != scaled && !cropped.isRecycled()) cropped.recycle();
                    if (oriented != null && oriented != cropped && oriented != scaled && !oriented.isRecycled()) oriented.recycle();
                    if (orig != null && orig != oriented && orig != cropped && orig != scaled && !orig.isRecycled()) orig.recycle();
                }
            }).start();
        }
    }

    private static Matrix exifOrientationMatrix(int orientation) {
        Matrix m = new Matrix();
        switch (orientation) {
            case ExifInterface.ORIENTATION_ROTATE_90: m.postRotate(90f); return m;
            case ExifInterface.ORIENTATION_ROTATE_180: m.postRotate(180f); return m;
            case ExifInterface.ORIENTATION_ROTATE_270: m.postRotate(270f); return m;
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: m.postScale(-1f, 1f); return m;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL: m.postScale(1f, -1f); return m;
            case ExifInterface.ORIENTATION_TRANSPOSE: m.postRotate(90f); m.postScale(-1f, 1f); return m;
            case ExifInterface.ORIENTATION_TRANSVERSE: m.postRotate(270f); m.postScale(-1f, 1f); return m;
            default: return null;
        }
    }

    private void addSpacing(LinearLayout parent, int dp) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, UiChrome.dp(this, dp)));
        parent.addView(v);
    }

    @Override
    public void finish() {
        super.finish();
        UiChrome.applyExitTransition(this);
    }
}
