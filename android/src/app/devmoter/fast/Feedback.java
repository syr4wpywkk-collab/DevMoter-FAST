package app.devmoter.fast;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.HapticFeedbackConstants;
import android.view.View;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/** Haptics, local notifications and the background activity watcher (port of the iOS Feedback.swift). */
final class Feedback {
    private Feedback() { }

    // MARK: Haptics

    static void tap(View view) {
        if (view != null) view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP);
    }

    static void success(Context context) { vibrate(context, new long[]{0, 18, 60, 18}, new int[]{0, 120, 0, 200}); }
    static void warning(Context context) { vibrate(context, new long[]{0, 30, 80, 30}, new int[]{0, 200, 0, 140}); }
    static void error(Context context) { vibrate(context, new long[]{0, 40, 50, 40, 50, 40}, new int[]{0, 255, 0, 200, 0, 160}); }

    private static void vibrate(Context context, long[] timings, int[] amplitudes) {
        try {
            Vibrator vibrator = context.getSystemService(Vibrator.class);
            if (vibrator == null || !vibrator.hasVibrator()) return;
            vibrator.vibrate(vibrator.hasAmplitudeControl()
                ? VibrationEffect.createWaveform(timings, amplitudes, -1)
                : VibrationEffect.createWaveform(timings, -1));
        } catch (Exception ignored) { }
    }

    // MARK: Notifications

    private static final String CHANNEL = "activity";

    static void requestPermission(Activity activity) {
        ensureChannel(activity);
        if (Build.VERSION.SDK_INT >= 33 &&
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !Net.prefs(activity).getBoolean("notificationsAsked", false)) {
            Net.prefs(activity).edit().putBoolean("notificationsAsked", true).apply();
            activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 41);
        }
    }

    private static void ensureChannel(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, "応答とエージェント", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("応答の完了・失敗、エージェントの完了・承認待ちを通知します。");
        manager.createNotificationChannel(channel);
    }

    static void post(Context context, String title, String body, String id) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        ensureChannel(context);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        Intent open = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent intent = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification notification = new Notification.Builder(context, CHANNEL)
            .setSmallIcon(context.getResources().getIdentifier("ic_notification", "drawable", context.getPackageName()))
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(intent)
            .setAutoCancel(true)
            .build();
        manager.notify(id, 1, notification);
    }

    // MARK: Activity watcher

    enum Outcome { NONE, SUCCESS, ATTENTION }

    /** Compares session/agent states with the previous check and notifies completions, failures and approvals. Blocking; call off the main thread. */
    static Outcome check(Context context, Net.Api api) {
        Map<String, String> now = new HashMap<>();
        Map<String, String> titles = new HashMap<>();
        JSONObject active = null;
        try {
            Object value = api.get("/api/opencode/session/active");
            if (value instanceof JSONObject) active = (JSONObject) value;
        } catch (Net.ApiError ignored) { }
        if (active != null) for (Iterator<String> it = active.keys(); it.hasNext();) now.put("session:" + it.next(), "running");
        try {
            JSONArray runs = Net.list(api.get("/api/agent-runs"), "runs");
            for (int i = 0; i < runs.length(); i++) {
                JSONObject run = runs.optJSONObject(i);
                if (run == null || Net.string(run.opt("id")) == null) continue;
                String id = Net.string(run.opt("id"));
                now.put("run:" + id, run.optString("state", "unknown"));
                titles.put("run:" + id, run.optString("task", run.optString("title", id)));
            }
        } catch (Net.ApiError ignored) { }

        String key = "watch." + api.profile.id;
        String stored = Net.prefs(context).getString(key, null);
        Map<String, String> previous = null;
        if (stored != null) {
            previous = new HashMap<>();
            try {
                JSONObject o = new JSONObject(stored);
                for (Iterator<String> it = o.keys(); it.hasNext();) { String k = it.next(); previous.put(k, o.optString(k)); }
            } catch (Exception ignored) { }
        }
        if (previous != null && active == null) {
            for (Map.Entry<String, String> e : previous.entrySet()) if (e.getKey().startsWith("session:")) now.put(e.getKey(), e.getValue());
        }
        Net.prefs(context).edit().putString(key, new JSONObject(now).toString()).apply();
        if (previous == null) return Outcome.NONE;

        Outcome outcome = Outcome.NONE;
        String host = api.profile.name;
        long stamp = System.currentTimeMillis();
        for (Map.Entry<String, String> e : previous.entrySet()) {
            String id = e.getKey();
            if (!id.startsWith("session:") || !"running".equals(e.getValue()) || now.containsKey(id)) continue;
            String result = sessionOutcome(api, id.substring("session:".length()));
            if ("interrupted".equals(result)) continue;
            if ("failed".equals(result)) {
                post(context, "応答が失敗しました", host, id + "-failed-" + stamp);
                outcome = Outcome.ATTENTION;
            } else {
                post(context, "応答が完了しました", host, id + "-done-" + stamp);
                if (outcome == Outcome.NONE) outcome = Outcome.SUCCESS;
            }
        }
        for (Map.Entry<String, String> e : now.entrySet()) {
            String id = e.getKey(), state = e.getValue();
            if (!id.startsWith("run:") || state.equals(previous.get(id))) continue;
            String task = titles.containsKey(id) ? titles.get(id) : "";
            if ("completed".equals(state)) {
                post(context, "エージェントが完了しました", task, id + "-completed");
                if (outcome == Outcome.NONE) outcome = Outcome.SUCCESS;
            } else if ("failed".equals(state)) {
                post(context, "エージェントが失敗しました", task, id + "-failed");
                outcome = Outcome.ATTENTION;
            } else if ("waiting_for_approval".equals(state)) {
                post(context, "承認が必要です", task, id + "-approval-" + stamp);
                outcome = Outcome.ATTENTION;
            }
        }
        return outcome;
    }

    /** "failed", "interrupted", or "" for a normal finish, read from the end of the session context. */
    private static String sessionOutcome(Net.Api api, String id) {
        try {
            JSONArray context = Net.list(api.get("/api/opencode/session/" + Net.pathSegment(id) + "/context"), "context");
            for (int i = context.length() - 1; i >= 0; i--) {
                JSONObject item = context.optJSONObject(i);
                if (item == null) continue;
                String type = item.optString("type");
                if ("idle".equals(type)) {
                    String outcome = item.optString("outcome", "");
                    if (!outcome.isEmpty()) return outcome;
                } else if ("assistant".equals(type)) {
                    Object failure = item.opt("error");
                    if (failure == null || failure == JSONObject.NULL) return "";
                    String name = failure instanceof JSONObject ? ((JSONObject) failure).optString("name") : "";
                    return "MessageAbortedError".equals(name) ? "interrupted" : "failed";
                } else if ("user".equals(type)) return "";
            }
        } catch (Net.ApiError ignored) { }
        return "";
    }

    // MARK: Background refresh (JobScheduler, ~15 minutes, network required)

    static void scheduleRefresh(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) return;
        JobInfo job = new JobInfo.Builder(43, new ComponentName(context, WatchJob.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(15 * 60 * 1000L)
            .setPersisted(false)
            .build();
        scheduler.schedule(job);
    }

    public static final class WatchJob extends JobService {
        @Override public boolean onStartJob(JobParameters params) {
            Context context = getApplicationContext();
            Net.IO.execute(() -> {
                for (Net.Profile profile : Net.Profiles.load(context)) {
                    Net.Api api = new Net.Api(context, profile, true);
                    if (api.hasCredentials()) check(context, api);
                }
                jobFinished(params, false);
            });
            return true;
        }
        @Override public boolean onStopJob(JobParameters params) { return true; }
    }
}
