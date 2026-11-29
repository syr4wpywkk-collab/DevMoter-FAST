package app.devmoter.fast;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.function.Consumer;

/** Base for screens bound to one paired PC: top bar, offline banner, async API calls and sign-out on 401/403. */
abstract class Screen extends Activity {
    private static final Map<String, Net.Api> APIS = new HashMap<>();

    static synchronized Net.Api api(Activity context, Net.Profile profile) {
        Net.Api api = APIS.get(profile.id);
        if (api == null || !api.profile.origin.equals(profile.origin)) {
            api = new Net.Api(context, profile, true);
            APIS.put(profile.id, api);
        }
        return api;
    }

    static synchronized void forget(String profileId) { APIS.remove(profileId); }

    Net.Profile profile;
    Net.Api api;
    LinearLayout root, bar, actions;
    TextView title, banner;
    boolean destroyed;
    private final Runnable connectivity = this::updateBanner;
    private boolean watching;
    /** Notifications + haptics for session/agent transitions while any server screen is in front. */
    private final Runnable watcher = new Runnable() {
        @Override public void run() {
            if (!watching || destroyed) return;
            Net.IO.execute(() -> {
                Feedback.Outcome outcome = Feedback.check(getApplicationContext(), api);
                Net.MAIN.post(() -> {
                    if (destroyed) return;
                    if (outcome == Feedback.Outcome.SUCCESS) Feedback.success(Screen.this);
                    else if (outcome == Feedback.Outcome.ATTENTION) Feedback.warning(Screen.this);
                });
            });
            Net.MAIN.postDelayed(this, 6000);
        }
    };

    @Override protected void onResume() {
        super.onResume();
        if (api == null || !api.hasCredentials()) return;
        watching = true;
        Net.MAIN.removeCallbacks(watcher);
        Net.MAIN.post(watcher);
    }

    @Override protected void onPause() {
        watching = false;
        Net.MAIN.removeCallbacks(watcher);
        super.onPause();
    }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Ui.init(this);
        Net.Connectivity.start(getApplicationContext());
        String id = getIntent().getStringExtra("profile");
        profile = id == null ? null : Net.Profiles.find(this, id);
        if (profile == null) { finish(); return; }
        api = api(this, profile);
    }

    /** Builds the root column with a top bar; subclasses append their content to {@link #root}. */
    LinearLayout scaffold(String heading, boolean back) {
        root = Ui.column(this);
        root.setBackgroundColor(Ui.paper);
        bar = Ui.row(this);
        bar.setPadding(Ui.dp(this, back ? 4 : 16), Ui.dp(this, 4), Ui.dp(this, 8), Ui.dp(this, 4));
        bar.setMinimumHeight(Ui.dp(this, 56));
        if (back) {
            TextView up = Ui.link(this, "‹ 戻る", v -> finish());
            up.setContentDescription("戻る");
            bar.addView(up);
        }
        title = Ui.text(this, heading, 18, Ui.ink);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.END);
        title.setPadding(Ui.dp(this, back ? 4 : 0), 0, Ui.dp(this, 8), 0);
        bar.addView(title, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        actions = Ui.row(this);
        bar.addView(actions);
        root.addView(bar);
        root.addView(Ui.divider(this));
        banner = Ui.text(this, "", 13, Ui.ink);
        banner.setGravity(Gravity.CENTER);
        banner.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), Ui.dp(this, 8));
        banner.setBackgroundColor(Ui.surface);
        banner.setVisibility(View.GONE);
        root.addView(banner);
        Net.Connectivity.listen(connectivity);
        updateBanner();
        return root;
    }

    TextView action(String label, View.OnClickListener click) {
        TextView view = Ui.link(this, label, click);
        actions.addView(view);
        return view;
    }

    private void updateBanner() {
        if (banner == null) return;
        boolean offline = Net.Connectivity.offline();
        banner.setText(!Net.Connectivity.pathAvailable ? "オフラインです。保存済みの内容を表示しています。"
            : "PCに接続できません。再接続を待っています…");
        banner.setTextColor(Ui.danger);
        banner.setVisibility(offline ? View.VISIBLE : View.GONE);
    }

    <T> void run(Callable<T> work, Consumer<T> done) { run(work, done, null); }

    /** Runs blocking API work off the main thread; API errors are described (and 401/403 signs out). */
    <T> void run(Callable<T> work, Consumer<T> done, Consumer<String> failed) {
        Net.IO.execute(() -> {
            T value = null;
            Exception error = null;
            try { value = work.call(); } catch (Exception e) { error = e; }
            final T result = value;
            final Exception failure = error;
            Net.MAIN.post(() -> {
                if (destroyed || isFinishing()) return;
                if (failure == null) { if (done != null) done.accept(result); return; }
                String message = describe(failure);
                if (failed != null) failed.accept(message);
            });
        });
    }

    String describe(Exception error) {
        Feedback.error(this);
        if (error instanceof Net.ApiError) {
            Net.ApiError api = (Net.ApiError) error;
            if (api.unauthorized()) unauthorized();
            return api.getMessage();
        }
        return error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
    }

    void unauthorized() {
        api.signOut();
        startActivity(open(ServerActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        if (!(this instanceof ServerActivity)) finish();
    }

    Intent open(Class<?> screen) { return new Intent(this, screen).putExtra("profile", profile.id); }

    void goHome() {
        startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        finish();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        Net.Connectivity.unlisten(connectivity);
        super.onDestroy();
    }
}
