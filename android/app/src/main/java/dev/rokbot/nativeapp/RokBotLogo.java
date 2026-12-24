package dev.rokbot.nativeapp;

import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.drawable.Drawable;

/**
 * The RokBot Option C ("Pebble Spark") logo matching rokbot-logo.svg, drawn as vectors in a
 * 1024 x 1024 design box: a 30%-radius warm porcelain tile (#FAF7EF -> #E8E1D2) carrying the
 * matte-obsidian pebble chassis, +18 deg capsule eyes, and cobalt sapphire spark at {@link #GLYPH_SCALE}.
 */
final class RokBotLogo {
    private RokBotLogo() {}

    static final float TILE_RADIUS = 308f;
    static final int TILE_TOP = 0xFFFDFBF6;
    static final int TILE_BOTTOM = 0xFFF1ECE1;
    static final float GLYPH_SCALE = 0.94f;
    static final float GLYPH_CENTER_Y = 512f;

    /** Parsed once; drawing only reads it. */
    private static final Path CHASSIS = buildChassis();
    private static final Shader HEAD_FILL = new LinearGradient(512f, 172f, 512f, 872f, 0xFF34363C, 0xFF151619, Shader.TileMode.CLAMP);

    /** A copy of the chassis outline (1024 design box) the caller may transform (notification icon). */
    static Path chassisPath() {
        return new Path(CHASSIS);
    }

    private static Path buildChassis() {
        Path head = new Path();
        head.moveTo(512f, 172f);
        head.cubicTo(740f, 172f, 862f, 294f, 862f, 522f);
        head.cubicTo(862f, 750f, 740f, 872f, 512f, 872f);
        head.cubicTo(284f, 872f, 162f, 750f, 162f, 522f);
        head.cubicTo(162f, 294f, 284f, 172f, 512f, 172f);
        head.close();
        return head;
    }

    /** Draws the logo into a size x size box at the canvas origin. */
    static void draw(Canvas canvas, float size) {
        if (size <= 0f) return;
        canvas.save();
        float s = size / 1024f;
        canvas.scale(s, s);

        // Tile: CSS linear-gradient(160deg) runs from (287.55, -104.66) to (736.45, 1128.66).
        Paint tile = new Paint(Paint.ANTI_ALIAS_FLAG);
        tile.setShader(new LinearGradient(287.55f, -104.66f, 736.45f, 1128.66f,
                TILE_TOP, TILE_BOTTOM, Shader.TileMode.CLAMP));
        canvas.drawRoundRect(new RectF(0f, 0f, 1024f, 1024f), TILE_RADIUS, TILE_RADIUS, tile);

        Paint rim = new Paint(Paint.ANTI_ALIAS_FLAG);
        rim.setStyle(Paint.Style.STROKE);
        rim.setStrokeWidth(8f);
        rim.setColor(0xEBFFFFFF);
        canvas.drawRoundRect(new RectF(12f, 12f, 1012f, 1012f), 296f, 296f, rim);

        // Hairline edge: at least one device pixel so the warm porcelain tile reads on light pages.
        float edgeWidth = Math.max(4f, 1f / s);
        Paint edge = new Paint(Paint.ANTI_ALIAS_FLAG);
        edge.setStyle(Paint.Style.STROKE);
        edge.setStrokeWidth(edgeWidth);
        edge.setColor(0x1A1F1E1B);
        float e = edgeWidth / 2f;
        canvas.drawRoundRect(new RectF(e, e, 1024f - e, 1024f - e), TILE_RADIUS - e, TILE_RADIUS - e, edge);

        // Head: translate(512 512) scale(0.84) translate(-512 -512), as in the master SVG.
        canvas.translate(512f, 512f);
        canvas.scale(GLYPH_SCALE, GLYPH_SCALE);
        canvas.translate(-512f, -GLYPH_CENTER_Y);
        drawHead(canvas);
        canvas.restore();
    }

    /** The dark pebble head alone, in master coordinates. */
    static void drawHead(Canvas canvas) {
        Path head = CHASSIS;
        Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        fill.setShader(HEAD_FILL);
        canvas.drawPath(head, fill);
        Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        stroke.setStyle(Paint.Style.STROKE);
        stroke.setStrokeWidth(18f);
        stroke.setStrokeJoin(Paint.Join.ROUND);
        stroke.setColor(0xFF3D4047);
        canvas.drawPath(head, stroke);
        Paint eye = new Paint(Paint.ANTI_ALIAS_FLAG);
        eye.setColor(0xFFFFFAF0);
        canvas.save();
        canvas.rotate(18f, 392f, 522f);
        canvas.drawRoundRect(new RectF(332f, 390f, 452f, 654f), 60f, 60f, eye);
        canvas.restore();
        canvas.save();
        canvas.rotate(18f, 632f, 522f);
        canvas.drawRoundRect(new RectF(572f, 390f, 692f, 654f), 60f, 60f, eye);
        canvas.restore();
        Paint accentGlow = new Paint(Paint.ANTI_ALIAS_FLAG);
        accentGlow.setColor(0x2E0A84FF);
        canvas.drawCircle(852f, 182f, 64f, accentGlow);
        Paint accent = new Paint(Paint.ANTI_ALIAS_FLAG);
        accent.setColor(0xFF0A84FF);
        canvas.drawCircle(852f, 182f, 46f, accent);
    }

    /** The logo as a Drawable, centered in its bounds (native pages, React Native app-mark overlays). */
    static final class LogoDrawable extends Drawable {
        private final int intrinsic;

        LogoDrawable() { this(-1); }

        LogoDrawable(int intrinsicSizePx) { this.intrinsic = intrinsicSizePx; }

        @Override
        public void draw(Canvas canvas) {
            Rect b = getBounds();
            float size = Math.min(b.width(), b.height());
            if (size <= 0) return;
            canvas.save();
            canvas.translate(b.left + (b.width() - size) / 2f, b.top + (b.height() - size) / 2f);
            RokBotLogo.draw(canvas, size);
            canvas.restore();
        }

        @Override public void setAlpha(int alpha) {}
        @Override public void setColorFilter(ColorFilter colorFilter) {}
        @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
        @Override public int getIntrinsicWidth() { return intrinsic; }
        @Override public int getIntrinsicHeight() { return intrinsic; }
    }
}
