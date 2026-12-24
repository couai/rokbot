package dev.rokbot.nativeapp;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.util.TypedValue;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;

import java.util.ArrayList;
import java.util.List;

/**
 * Magpie-style visual context window treemap & grid breakdown view.
 * Shows proportional blocks for System Prompt, Tools, Tool Results, Conversation, and Remaining space,
 * along with a compaction threshold progress bar + threshold tick label along the bottom.
 */
public final class BotContextChartView extends View {
    public static final int MODE_TREEMAP = 0;
    public static final int MODE_GRID = 1;

    public interface OnCategorySelectedListener {
        void onCategorySelected(String category);
    }

    private static final class HitTile {
        final String category;
        final RectF rect;

        HitTile(String category, float l, float t, float r, float b) {
            this.category = category;
            this.rect = new RectF(l, t, r, b);
        }
    }

    private int mMode = MODE_TREEMAP;
    private BotContextModel.ContextSnapshot mSnapshot;
    private boolean mZh = true;
    private OnCategorySelectedListener mListener;
    private final List<HitTile> mHitTiles = new ArrayList<>();
    private float mDownX;
    private float mDownY;
    private final int mTouchSlop;

    private final Paint mFillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint mStrokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint mHatchPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint mTextPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint mSubTextPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF mRect = new RectF();
    private final Path mClipPath = new Path();

    public BotContextChartView(Context context) {
        super(context);
        mZh = Localize.isChinese(context);
        mTouchSlop = ViewConfiguration.get(context).getScaledTouchSlop();
        mStrokePaint.setStyle(Paint.Style.STROKE);
        mHatchPaint.setStyle(Paint.Style.STROKE);
        mTextPaint.setTypeface(Typeface.DEFAULT_BOLD);
    }

    public void setOnCategorySelectedListener(OnCategorySelectedListener listener) {
        mListener = listener;
    }

    public void setSnapshot(BotContextModel.ContextSnapshot snapshot) {
        mSnapshot = snapshot;
        invalidate();
    }

    public void setMode(int mode) {
        if (mMode != mode) {
            mMode = mode;
            invalidate();
        }
    }

    public int getMode() {
        return mMode;
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int w = MeasureSpec.getSize(widthMeasureSpec);
        int desiredH = UiChrome.dp(getContext(), mMode == MODE_GRID ? 182 : 192);
        setMeasuredDimension(w, resolveSize(desiredH, heightMeasureSpec));
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (mListener == null || mMode != MODE_TREEMAP || mHitTiles.isEmpty()) {
            return super.onTouchEvent(event);
        }
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            mDownX = event.getX();
            mDownY = event.getY();
            return true;
        }
        if (action == MotionEvent.ACTION_UP) {
            float dx = event.getX() - mDownX;
            float dy = event.getY() - mDownY;
            if (dx * dx + dy * dy <= mTouchSlop * mTouchSlop * 2f) {
                float x = event.getX();
                float y = event.getY();
                for (HitTile tile : mHitTiles) {
                    if (tile.rect.contains(x, y)) {
                        mListener.onCategorySelected(tile.category);
                        return true;
                    }
                }
            }
        }
        return super.onTouchEvent(event);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float w = getWidth();
        float h = getHeight();
        if (w <= 0f || h <= 0f) return;

        UiChrome.Palette p = UiChrome.palette(getContext());
        boolean dark = p.dark;

        // Colors matching Magpie's category palette (System=Purple, Tools=Sky, ToolResults=Orange, Conv=Indigo)
        int sysFill = dark ? 0x3D9333EA : 0x249333EA;
        int sysStroke = dark ? 0xFFA855F7 : 0xFF9333EA;
        int toolsFill = dark ? 0x3D0EA5E9 : 0x240EA5E9;
        int toolsStroke = dark ? 0xFF38BDF8 : 0xFF0284C7;
        int resFill = dark ? 0x42EA580C : 0x26EA580C;
        int resStroke = dark ? 0xFFFB923C : 0xFFEA580C;
        int convFill = dark ? 0x424F46E5 : 0x264F46E5;
        int convStroke = dark ? 0xFF818CF8 : 0xFF4F46E5;
        int remFill = dark ? 0xFF23232A : 0xFFF7F7FA;
        int remStroke = p.border;

        long sysTok = 0L, toolsTok = 0L, resTok = 0L, convTok = 0L, remTok = 0L, totalCap = 0L;
        if (mSnapshot != null && mSnapshot.breakdown != null) {
            sysTok = Math.max(0L, mSnapshot.breakdown.systemTokens);
            toolsTok = Math.max(0L, mSnapshot.breakdown.toolsTokens);
            resTok = Math.max(0L, mSnapshot.breakdown.toolResultsTokens);
            convTok = Math.max(0L, mSnapshot.breakdown.conversationTokens);
            remTok = Math.max(0L, mSnapshot.breakdown.remainingTokens);
            totalCap = Math.max(sysTok + toolsTok + resTok + convTok + remTok, mSnapshot.contextWindowTokens);
        }
        if (totalCap <= 0L) totalCap = 1L;

        float barAreaH = UiChrome.dp(getContext(), 28);
        float chartH = Math.max(UiChrome.dp(getContext(), 100), h - barAreaH - UiChrome.dp(getContext(), 8));
        mHitTiles.clear();

        if (mMode == MODE_GRID) {
            drawGrid(canvas, w, chartH, totalCap, sysTok, toolsTok, resTok, convTok,
                    sysStroke, toolsStroke, resStroke, convStroke, remFill, remStroke, dark);
        } else {
            drawTreemap(canvas, w, chartH, totalCap, sysTok, toolsTok, resTok, convTok, remTok,
                    sysFill, sysStroke, toolsFill, toolsStroke, resFill, resStroke, convFill, convStroke,
                    remFill, remStroke, p);
        }

        // Bottom compaction threshold indicator track
        float trackTop = chartH + UiChrome.dp(getContext(), 10);
        float trackH = UiChrome.dp(getContext(), 6);
        float rad = trackH / 2f;
        mFillPaint.setStyle(Paint.Style.FILL);
        mFillPaint.setColor(dark ? 0xFF2E2E36 : 0xFFE5E7EB);
        mRect.set(0f, trackTop, w, trackTop + trackH);
        canvas.drawRoundRect(mRect, rad, rad, mFillPaint);

        long usedTok = sysTok + toolsTok + resTok + convTok;
        float usedFrac = Math.min(1f, Math.max(0f, (float) usedTok / (float) totalCap));
        if (usedFrac > 0f) {
            int barColor = p.success;
            if (mSnapshot != null) {
                if ("over_threshold".equals(mSnapshot.health)) barColor = p.danger;
                else if ("near_threshold".equals(mSnapshot.health) || "elevated".equals(mSnapshot.health)) barColor = p.warning;
            }
            mFillPaint.setColor(barColor);
            mRect.set(0f, trackTop, Math.max(trackH, w * usedFrac), trackTop + trackH);
            canvas.drawRoundRect(mRect, rad, rad, mFillPaint);
        }

        if (mSnapshot != null && mSnapshot.compaction != null && mSnapshot.compaction.enabled
                && mSnapshot.compaction.thresholdTokens > 0L && totalCap > 0L) {
            float thFrac = Math.min(1f, Math.max(0f, (float) mSnapshot.compaction.thresholdTokens / (float) totalCap));
            float tx = Math.max(UiChrome.dp(getContext(), 2), Math.min(w - UiChrome.dp(getContext(), 2), w * thFrac));
            mFillPaint.setColor(p.danger);
            float markerW = UiChrome.dp(getContext(), 2.5f);
            mRect.set(tx - markerW / 2f, trackTop - UiChrome.dp(getContext(), 3),
                    tx + markerW / 2f, trackTop + trackH + UiChrome.dp(getContext(), 3));
            canvas.drawRoundRect(mRect, markerW / 2f, markerW / 2f, mFillPaint);

            String thText = (mZh ? "阈值 " : "Threshold ")
                    + BotContextModel.formatTokens(mSnapshot.compaction.thresholdTokens);
            mSubTextPaint.setColor(p.danger);
            mSubTextPaint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 10.5f, getResources().getDisplayMetrics()));
            float textW = mSubTextPaint.measureText(thText);
            float textX = Math.max(0f, Math.min(w - textW, tx - textW / 2f));
            canvas.drawText(thText, textX, trackTop + trackH + UiChrome.dp(getContext(), 15), mSubTextPaint);
        }
    }

    private void drawTreemap(Canvas canvas, float w, float h, long totalCap,
                             long sysTok, long toolsTok, long resTok, long convTok, long remTok,
                             int sysFill, int sysStroke, int toolsFill, int toolsStroke,
                             int resFill, int resStroke, int convFill, int convStroke,
                             int remFill, int remStroke, UiChrome.Palette p) {
        float gap = UiChrome.dp(getContext(), 6);
        float radius = UiChrome.dp(getContext(), 12);
        long usedTok = sysTok + toolsTok + resTok + convTok;
        float usedFrac = Math.min(1f, Math.max(0f, (float) usedTok / (float) totalCap));

        // Ensure used column gets readable width when non-zero (between 30% and 100%)
        float usedW;
        if (usedTok <= 0L) {
            usedW = 0f;
        } else if (remTok <= 0L) {
            usedW = w;
        } else {
            usedW = Math.max(w * 0.36f, Math.min(w - gap - w * 0.20f, w * usedFrac));
        }

        if (usedW > 0f && usedTok > 0L) {
            long[] vals = { sysTok, toolsTok, resTok, convTok };
            int[] fills = { sysFill, toolsFill, resFill, convFill };
            int[] strokes = { sysStroke, toolsStroke, resStroke, convStroke };
            String[] labels = {
                    mZh ? "系统提示词" : "System",
                    mZh ? "工具" : "Tools",
                    mZh ? "工具结果" : "Tool Results",
                    mZh ? "会话内容" : "Conversation",
            };

            // Count non-zero buckets so min tile height can still fit cleanly
            int activeCount = 0;
            for (long v : vals) if (v > 0L) activeCount++;
            float availH = Math.max(1f, h - Math.max(0, activeCount - 1) * gap);
            float minTileH = UiChrome.dp(getContext(), 16);
            float[] heights = new float[4];
            float sumSmall = 0f;
            long largeTokSum = 0L;
            for (int i = 0; i < 4; i++) {
                if (vals[i] <= 0L) continue;
                float prop = availH * ((float) vals[i] / (float) usedTok);
                if (prop < minTileH) {
                    heights[i] = minTileH;
                    sumSmall += minTileH;
                } else {
                    largeTokSum += vals[i];
                }
            }
            float restH = Math.max(0f, availH - sumSmall);
            for (int i = 0; i < 4; i++) {
                if (vals[i] > 0L && heights[i] == 0f) {
                    heights[i] = largeTokSum > 0L ? restH * ((float) vals[i] / (float) largeTokSum) : minTileH;
                }
            }

            String[] categories = { "system", "tools", "tool_results", "conversation" };
            float curY = 0f;
            for (int i = 0; i < 4; i++) {
                if (vals[i] <= 0L) continue;
                float tileH = heights[i];
                if (curY + tileH > h) tileH = Math.max(4f, h - curY);
                mHitTiles.add(new HitTile(categories[i], 0f, curY, usedW, curY + tileH));
                drawTile(canvas, 0f, curY, usedW, curY + tileH, radius, fills[i], strokes[i],
                        labels[i], BotContextModel.formatTokens(vals[i]), false, p);
                curY += tileH + gap;
            }
        }

        if (remTok > 0L || usedTok <= 0L) {
            float remX = usedW > 0f ? usedW + gap : 0f;
            if (remX < w) {
                int remPct = totalCap > 0L ? (int) Math.round(100.0 * remTok / totalCap) : 100;
                String sub = remTok > 0L
                        ? (BotContextModel.formatTokens(remTok) + " · " + remPct + "%")
                        : (mZh ? "等待请求数据" : "Waiting for turn");
                mHitTiles.add(new HitTile("all", remX, 0f, w, h));
                drawTile(canvas, remX, 0f, w, h, radius, remFill, remStroke,
                        mZh ? "剩余空间" : "Remaining", sub, true, p);
            }
        }
    }

    private void drawTile(Canvas canvas, float l, float t, float r, float b, float radius,
                          int fill, int stroke, String title, String value, boolean hatch, UiChrome.Palette p) {
        if (r - l < 2f || b - t < 2f) return;
        mRect.set(l, t, r, b);
        mFillPaint.setStyle(Paint.Style.FILL);
        mFillPaint.setColor(fill);
        canvas.drawRoundRect(mRect, radius, radius, mFillPaint);

        if (hatch) {
            canvas.save();
            mClipPath.reset();
            mClipPath.addRoundRect(mRect, radius, radius, Path.Direction.CW);
            canvas.clipPath(mClipPath);
            mHatchPaint.setColor(p.dark ? 0x16FFFFFF : 0x12000000);
            mHatchPaint.setStrokeWidth(UiChrome.dp(getContext(), 1));
            float step = UiChrome.dp(getContext(), 10);
            float span = (r - l) + (b - t);
            for (float x = l - (b - t); x < l + span; x += step) {
                canvas.drawLine(x, b, x + (b - t), t, mHatchPaint);
            }
            canvas.restore();
        }

        mStrokePaint.setColor(stroke);
        mStrokePaint.setStrokeWidth(Math.max(1f, UiChrome.dp(getContext(), 1)));
        canvas.drawRoundRect(mRect, radius, radius, mStrokePaint);

        float tileH = b - t;
        float tileW = r - l;
        float pad = UiChrome.dp(getContext(), 10);
        if (tileH >= UiChrome.dp(getContext(), 38) && tileW >= UiChrome.dp(getContext(), 72)) {
            mTextPaint.setColor(hatch ? p.textSecondary : stroke);
            mTextPaint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 12, getResources().getDisplayMetrics()));
            canvas.drawText(title, l + pad, t + UiChrome.dp(getContext(), 18), mTextPaint);

            mSubTextPaint.setColor(hatch ? p.textMuted : stroke);
            mSubTextPaint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 11.5f, getResources().getDisplayMetrics()));
            canvas.drawText(value, l + pad, t + UiChrome.dp(getContext(), 35), mSubTextPaint);
        } else if (tileH >= UiChrome.dp(getContext(), 18) && tileW >= UiChrome.dp(getContext(), 64)) {
            mTextPaint.setColor(hatch ? p.textSecondary : stroke);
            mTextPaint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 10.5f, getResources().getDisplayMetrics()));
            canvas.drawText(title + " " + value, l + pad, t + tileH * 0.65f, mTextPaint);
        }
    }

    private void drawGrid(Canvas canvas, float w, float h, long totalCap,
                          long sysTok, long toolsTok, long resTok, long convTok,
                          int sysColor, int toolsColor, int resColor, int convColor,
                          int remFill, int remStroke, boolean dark) {
        final int cols = 10;
        final int rows = 6;
        final int totalCells = cols * rows;
        float gap = UiChrome.dp(getContext(), 4);
        float cellW = (w - gap * (cols - 1)) / cols;
        float cellH = (h - gap * (rows - 1)) / rows;
        float cellRad = UiChrome.dp(getContext(), 4);

        int sysCells = pctCells(sysTok, totalCap, totalCells);
        int toolsCells = pctCells(toolsTok, totalCap, totalCells);
        int resCells = pctCells(resTok, totalCap, totalCells);
        int convCells = pctCells(convTok, totalCap, totalCells);
        // Clamp total used cells to totalCells
        while (sysCells + toolsCells + resCells + convCells > totalCells) {
            if (convCells > 1) convCells--;
            else if (resCells > 1) resCells--;
            else if (toolsCells > 1) toolsCells--;
            else if (sysCells > 0) sysCells--;
            else break;
        }

        int idx = 0;
        for (int r = 0; r < rows; r++) {
            for (int c = 0; c < cols; c++) {
                float x = c * (cellW + gap);
                float y = r * (cellH + gap);
                mRect.set(x, y, x + cellW, y + cellH);
                int color;
                if (idx < sysCells) color = sysColor;
                else if (idx < sysCells + toolsCells) color = toolsColor;
                else if (idx < sysCells + toolsCells + resCells) color = resColor;
                else if (idx < sysCells + toolsCells + resCells + convCells) color = convColor;
                else color = dark ? 0xFF282830 : 0xFFECEEF3;

                mFillPaint.setStyle(Paint.Style.FILL);
                mFillPaint.setColor(color);
                canvas.drawRoundRect(mRect, cellRad, cellRad, mFillPaint);
                idx++;
            }
        }
    }

    private static int pctCells(long tokens, long totalCap, int totalCells) {
        if (tokens <= 0L || totalCap <= 0L) return 0;
        return Math.max(1, (int) Math.round(((double) tokens / (double) totalCap) * totalCells));
    }
}
