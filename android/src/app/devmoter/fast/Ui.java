package app.devmoter.fast;

import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.os.Build;
import android.text.format.DateUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Design tokens and small view builders shared by the native screens. */
final class Ui {
    private Ui() { }

    // Calm neutrals; color is spent on state (accent = action/running, danger, ok).
    static int paper, surface, ink, muted, line, accent, onAccent, danger, ok, terminalBg, terminalFg;

    static void init(Context context) {
        boolean dark = (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        paper = dark ? 0xFF16191D : 0xFFF7F8F9;
        surface = dark ? 0xFF1F2328 : 0xFFFFFFFF;
        ink = dark ? 0xFFE7E9EC : 0xFF1A1E23;
        muted = dark ? 0xFF9AA3AD : 0xFF59626D;
        line = dark ? 0xFF30363D : 0xFFDDE1E5;
        accent = dark ? 0xFF6AA5FF : 0xFF1B5FD1;
        onAccent = dark ? 0xFF0B1A33 : 0xFFFFFFFF;
        danger = dark ? 0xFFFF7B72 : 0xFFB3261E;
        ok = dark ? 0xFF56D364 : 0xFF1F7A34;
        terminalBg = 0xFF0E1116;
        terminalFg = 0xFFD8DEE4;
    }

    static int dp(Context context, float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.getResources().getDisplayMetrics()));
    }

    static void window(Activity activity, View root) {
        Window window = activity.getWindow();
        window.setStatusBarColor(paper);
        window.setNavigationBarColor(paper);
        boolean light = paper > 0xFF808080;
        int flags = 0;
        if (light) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        window.getDecorView().setSystemUiVisibility(flags);
        window.getDecorView().setBackgroundColor(paper);
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left, i.top, i.right, i.bottom);
            } else {
                v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return WindowInsets.CONSUMED;
        });
        activity.setContentView(root);
        root.requestApplyInsets();
    }

    static LinearLayout column(Context context) {
        LinearLayout layout = new LinearLayout(context);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    static LinearLayout row(Context context) {
        LinearLayout layout = new LinearLayout(context);
        layout.setOrientation(LinearLayout.HORIZONTAL);
        layout.setGravity(Gravity.CENTER_VERTICAL);
        return layout;
    }

    static TextView text(Context context, CharSequence value, float sp, int color) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setLineSpacing(0, 1.15f);
        return view;
    }

    static TextView heading(Context context, CharSequence value) {
        TextView view = text(context, value, 22, ink);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return view;
    }

    static TextView label(Context context, CharSequence value) {
        TextView view = text(context, value, 13, muted);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return view;
    }

    static GradientDrawable shape(int fill, int stroke, float radius, Context context) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp(context, radius));
        if (stroke != 0) d.setStroke(dp(context, 1), stroke);
        return d;
    }

    static Button button(Context context, String label, int style, View.OnClickListener click) {
        Button button = new Button(context);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        button.setMinHeight(dp(context, 44));
        button.setMinimumHeight(dp(context, 44));
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setStateListAnimator(null);
        button.setPadding(dp(context, 16), 0, dp(context, 16), 0);
        int fill = style == PRIMARY ? accent : style == DANGER ? 0x00000000 : surface;
        int stroke = style == PRIMARY ? 0 : style == DANGER ? danger : line;
        button.setTextColor(style == PRIMARY ? onAccent : style == DANGER ? danger : ink);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33808080), shape(fill, stroke, 8, context), null));
        button.setOnClickListener(v -> { Feedback.tap(v); click.onClick(v); });
        return button;
    }

    static final int PRIMARY = 0, SECONDARY = 1, DANGER = 2;

    static TextView link(Context context, String label, View.OnClickListener click) {
        TextView view = text(context, label, 15, accent);
        view.setPadding(dp(context, 12), dp(context, 12), dp(context, 12), dp(context, 12));
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33808080), null, shape(0xFFFFFFFF, 0, 8, context)));
        view.setOnClickListener(v -> { Feedback.tap(v); click.onClick(v); });
        return view;
    }

    static View divider(Context context) {
        View view = new View(context);
        view.setBackgroundColor(line);
        view.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(context, 0.5f))));
        return view;
    }

    static View rowBackground(View view) {
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x22808080), null, new android.graphics.drawable.ColorDrawable(0xFFFFFFFF)));
        view.setClickable(true);
        return view;
    }

    static LinearLayout.LayoutParams fill(int width, int height, float weight) {
        return new LinearLayout.LayoutParams(width, height, weight);
    }

    static LinearLayout.LayoutParams margins(Context context, int left, int top, int right, int bottom) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        p.setMargins(dp(context, left), dp(context, top), dp(context, right), dp(context, bottom));
        return p;
    }

    static String relative(long ms) {
        if (ms <= 0) return "";
        return DateUtils.getRelativeTimeSpanString(ms, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString();
    }

    static Typeface mono() { return Typeface.MONOSPACE; }
}
