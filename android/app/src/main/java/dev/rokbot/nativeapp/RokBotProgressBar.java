package dev.rokbot.nativeapp;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.view.View;
import android.view.animation.LinearInterpolator;

/**
 * Custom RokBot-styled pill progress bar supporting both determinate fractions
 * and smooth indeterminate sweep animations (replacing stock android.widget.ProgressBar).
 */
public final class RokBotProgressBar extends View {
    private boolean mIndeterminate = true;
    private float mFraction = 0f;
    private int mFillColor = 0;
    private int mTrackColor = 0;
    private float mPhase = 0f;
    private ValueAnimator mAnimator;

    private final Paint mPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF mRect = new RectF();

    public RokBotProgressBar(Context context) {
        super(context);
        mPaint.setStyle(Paint.Style.FILL);
    }

    public void setIndeterminate(boolean indeterminate) {
        if (mIndeterminate != indeterminate) {
            mIndeterminate = indeterminate;
            updateAnimationState();
            invalidate();
        }
    }

    public void setProgressFraction(float fraction) {
        mIndeterminate = false;
        mFraction = Math.max(0f, Math.min(1f, fraction));
        updateAnimationState();
        invalidate();
    }

    public void setFillColor(int color) {
        mFillColor = color;
        invalidate();
    }

    public void setTrackColor(int color) {
        mTrackColor = color;
        invalidate();
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int w = MeasureSpec.getSize(widthMeasureSpec);
        int desiredH = UiChrome.dp(getContext(), 6);
        setMeasuredDimension(w, resolveSize(desiredH, heightMeasureSpec));
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        updateAnimationState();
    }

    @Override
    protected void onDetachedFromWindow() {
        stopAnimator();
        super.onDetachedFromWindow();
    }

    @Override
    public void setVisibility(int visibility) {
        super.setVisibility(visibility);
        updateAnimationState();
    }

    private void updateAnimationState() {
        if (mIndeterminate && getVisibility() == VISIBLE && isAttachedToWindow()) {
            if (mAnimator == null) {
                mAnimator = ValueAnimator.ofFloat(0f, 1f);
                mAnimator.setDuration(1100L);
                mAnimator.setRepeatCount(ValueAnimator.INFINITE);
                mAnimator.setInterpolator(new LinearInterpolator());
                mAnimator.addUpdateListener(anim -> {
                    mPhase = (Float) anim.getAnimatedValue();
                    invalidate();
                });
                mAnimator.start();
            }
        } else {
            stopAnimator();
        }
    }

    private void stopAnimator() {
        if (mAnimator != null) {
            mAnimator.cancel();
            mAnimator = null;
        }
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        float w = getWidth();
        float h = getHeight();
        if (w <= 0f || h <= 0f) return;

        UiChrome.Palette p = UiChrome.palette(getContext());
        int track = mTrackColor != 0 ? mTrackColor : (p.dark ? 0xFF2E2E36 : 0xFFE5E7EB);
        int fill = mFillColor != 0 ? mFillColor : p.accent;
        float r = h / 2f;

        mPaint.setColor(track);
        mRect.set(0f, 0f, w, h);
        canvas.drawRoundRect(mRect, r, r, mPaint);

        if (mIndeterminate) {
            float segW = Math.max(h * 2f, w * 0.34f);
            float start = -segW + (w + segW) * mPhase;
            float left = Math.max(0f, start);
            float right = Math.min(w, start + segW);
            if (right > left) {
                mPaint.setColor(fill);
                mRect.set(left, 0f, right, h);
                canvas.drawRoundRect(mRect, r, r, mPaint);
            }
        } else if (mFraction > 0f) {
            float right = Math.max(h, w * mFraction);
            mPaint.setColor(fill);
            mRect.set(0f, 0f, Math.min(w, right), h);
            canvas.drawRoundRect(mRect, r, r, mPaint);
        }
    }
}
