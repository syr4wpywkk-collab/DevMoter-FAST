package app.devmoter.fast;

import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.CheckBox;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/** One paired PC: Sessions / Terminal / Agents / PC tabs, plus the activity watcher (notifications + haptics). */
public final class ServerActivity extends Screen {
    private static final String SESSIONS = "/api/opencode/session?limit=80";
    private static final String[] TABS = {"セッション", "ターミナル", "エージェント", "PC"};
    private final TextView[] tabButtons = new TextView[TABS.length];
    private final LinearLayout[] panes = new LinearLayout[TABS.length];
    private final TextView[] errors = new TextView[TABS.length];
    private int tab;
    private boolean visible;
    private boolean persistent;
    private String opening;
    private final Runnable watcher = new Runnable() {
        @Override public void run() {
            if (!visible || destroyed) return;
            Net.IO.execute(() -> {
                Feedback.Outcome outcome = Feedback.check(getApplicationContext(), api);
                Net.MAIN.post(() -> {
                    if (outcome == Feedback.Outcome.SUCCESS) Feedback.success(ServerActivity.this);
                    else if (outcome == Feedback.Outcome.ATTENTION) Feedback.warning(ServerActivity.this);
                });
            });
            Net.MAIN.postDelayed(this, 6000);
        }
    };
    private final Runnable agentPoll = new Runnable() {
        @Override public void run() { if (visible && tab == 2) loadAgents(); }
    };

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (profile == null) return;
        tab = saved == null ? 0 : saved.getInt("tab", 0);
        build();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        build();
    }

    private void build() {
        if (!api.hasCredentials()) { buildSignedOut(); return; }
        scaffold(profile.name, false);
        action("ホーム", v -> goHome());
        FrameLayout stack = new FrameLayout(this);
        for (int i = 0; i < TABS.length; i++) {
            LinearLayout pane = Ui.column(this);
            errors[i] = Ui.text(this, "", 13, Ui.danger);
            errors[i].setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), 0);
            errors[i].setVisibility(View.GONE);
            ScrollView scroll = new ScrollView(this);
            scroll.setFillViewport(true);
            LinearLayout wrapper = Ui.column(this);
            wrapper.addView(errors[i]);
            wrapper.addView(pane);
            scroll.addView(wrapper);
            scroll.setVisibility(i == tab ? View.VISIBLE : View.GONE);
            panes[i] = pane;
            stack.addView(scroll);
        }
        root.addView(stack, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        root.addView(Ui.divider(this));
        LinearLayout nav = Ui.row(this);
        nav.setBackgroundColor(Ui.surface);
        for (int i = 0; i < TABS.length; i++) {
            final int index = i;
            TextView button = Ui.text(this, TABS[i], 13, Ui.muted);
            button.setGravity(Gravity.CENTER);
            button.setPadding(0, Ui.dp(this, 16), 0, Ui.dp(this, 16));
            Ui.rowBackground(button);
            button.setOnClickListener(v -> { Feedback.tap(v); select(index); });
            tabButtons[i] = button;
            nav.addView(button, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        }
        root.addView(nav);
        Ui.window(this, root);
        Feedback.requestPermission(this);
        select(tab);
    }

    private void buildSignedOut() {
        LinearLayout box = Ui.column(this);
        box.setBackgroundColor(Ui.paper);
        box.setGravity(Gravity.CENTER);
        int pad = Ui.dp(this, 32);
        box.setPadding(pad, pad, pad, pad);
        TextView heading = Ui.heading(this, "再ペアリングが必要です");
        heading.setGravity(Gravity.CENTER);
        box.addView(heading);
        TextView body = Ui.text(this, "PCで devmoter connect を実行し、ホーム画面からQRコードを読み取り直してください。", 15, Ui.muted);
        body.setGravity(Gravity.CENTER);
        box.addView(body, Ui.margins(this, 0, 8, 0, 24));
        box.addView(Ui.button(this, "ホームに戻る", Ui.PRIMARY, v -> goHome()));
        Ui.window(this, box);
    }

    private void select(int index) {
        tab = index;
        for (int i = 0; i < TABS.length; i++) {
            ((View) panes[i].getParent().getParent()).setVisibility(i == index ? View.VISIBLE : View.GONE);
            tabButtons[i].setTextColor(i == index ? Ui.accent : Ui.muted);
            tabButtons[i].setTypeface(Typeface.create("sans-serif-medium", i == index ? Typeface.BOLD : Typeface.NORMAL));
            tabButtons[i].setSelected(i == index);
        }
        actions.removeAllViews();
        if (index == 0) action("新規", v -> createSession());
        action("更新", v -> reload());
        action("ホーム", v -> goHome());
        reload();
    }

    private void reload() {
        if (tab == 0) loadSessions();
        else if (tab == 1) loadTerminals();
        else if (tab == 2) loadAgents();
        else loadHost();
    }

    @Override protected void onResume() {
        super.onResume();
        visible = true;
        if (!api.hasCredentials()) return;
        Net.MAIN.removeCallbacks(watcher);
        Net.MAIN.post(watcher);
        if (panes[0] != null) reload();
    }

    @Override protected void onPause() {
        visible = false;
        Net.MAIN.removeCallbacks(watcher);
        Net.MAIN.removeCallbacks(agentPoll);
        super.onPause();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putInt("tab", tab);
    }

    private void showError(int index, String message) {
        errors[index].setText(message == null ? "" : message);
        errors[index].setVisibility(message == null || message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private TextView empty(String message) {
        TextView view = Ui.text(this, message, 15, Ui.muted);
        view.setGravity(Gravity.CENTER);
        view.setPadding(Ui.dp(this, 24), Ui.dp(this, 48), Ui.dp(this, 24), Ui.dp(this, 48));
        return view;
    }

    private TextView section(String label) {
        TextView view = Ui.label(this, label);
        view.setPadding(Ui.dp(this, 16), Ui.dp(this, 24), Ui.dp(this, 16), Ui.dp(this, 8));
        return view;
    }

    private LinearLayout listRow(String primary, String secondary, boolean monoSecondary) {
        LinearLayout row = Ui.column(this);
        row.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 12));
        row.setMinimumHeight(Ui.dp(this, 56));
        TextView first = Ui.text(this, primary, 16, Ui.ink);
        first.setSingleLine(true);
        first.setEllipsize(TextUtils.TruncateAt.END);
        row.addView(first);
        if (secondary != null && !secondary.isEmpty()) {
            TextView second = Ui.text(this, secondary, 13, Ui.muted);
            if (monoSecondary) second.setTypeface(Ui.mono());
            second.setSingleLine(true);
            second.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            row.addView(second);
        }
        Ui.rowBackground(row);
        return row;
    }

    // MARK: Sessions

    private List<JSONObject> parseSessions(Object json) {
        List<JSONObject> list = new ArrayList<>();
        JSONArray array = Net.list(json, "sessions");
        for (int i = 0; i < array.length(); i++) {
            JSONObject o = array.optJSONObject(i);
            if (o != null && Net.string(o.opt("id")) != null) list.add(o);
        }
        Collections.sort(list, (a, b) -> Long.compare(updated(b), updated(a)));
        return list;
    }

    static long updated(JSONObject session) {
        JSONObject time = session.optJSONObject("time");
        if (time == null) return 0;
        return Net.date(time.has("updated") ? time.opt("updated") : time.opt("created"));
    }

    static String sessionTitle(JSONObject session) {
        String title = session.optString("title", "").trim();
        return title.isEmpty() ? "無題のセッション" : title;
    }

    private void loadSessions() {
        if (panes[0].getChildCount() == 0) {
            Object cached = api.cached(SESSIONS);
            if (cached != null) renderSessions(parseSessions(cached), new HashSet<>());
        }
        run(() -> {
            List<JSONObject> sessions = parseSessions(api.cachedGet(SESSIONS).json);
            Set<String> running = new HashSet<>();
            try {
                Object active = api.get("/api/opencode/session/active");
                if (active instanceof JSONObject) for (Iterator<String> it = ((JSONObject) active).keys(); it.hasNext();) running.add(it.next());
            } catch (Net.ApiError ignored) { }
            return new Object[]{sessions, running};
        }, result -> {
            @SuppressWarnings("unchecked") List<JSONObject> sessions = (List<JSONObject>) result[0];
            @SuppressWarnings("unchecked") Set<String> running = (Set<String>) result[1];
            showError(0, null);
            renderSessions(sessions, running);
        }, message -> showError(0, message));
    }

    private void renderSessions(List<JSONObject> sessions, Set<String> running) {
        LinearLayout pane = panes[0];
        pane.removeAllViews();
        if (sessions.isEmpty()) { pane.addView(empty("セッションはまだありません")); return; }
        ArrayList<String> ids = new ArrayList<>(), titles = new ArrayList<>();
        for (JSONObject s : sessions) { ids.add(Net.string(s.opt("id"))); titles.add(sessionTitle(s)); }
        for (int i = 0; i < sessions.size(); i++) {
            JSONObject session = sessions.get(i);
            String id = ids.get(i);
            LinearLayout line = Ui.row(this);
            LinearLayout text = listRow(titles.get(i), Ui.relative(updated(session)), false);
            text.setBackground(null);
            line.addView(text, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            if (running.contains(id)) {
                ProgressBar spinner = new ProgressBar(this);
                spinner.setIndeterminate(true);
                spinner.setContentDescription("実行中");
                line.addView(spinner, new LinearLayout.LayoutParams(Ui.dp(this, 20), Ui.dp(this, 20)));
                line.setPadding(0, 0, Ui.dp(this, 16), 0);
            }
            Ui.rowBackground(line);
            final int index = i;
            line.setOnClickListener(v -> { Feedback.tap(v); openChat(ids, titles, index); });
            if (i > 0) pane.addView(Ui.divider(this));
            pane.addView(line);
        }
    }

    private void openChat(ArrayList<String> ids, ArrayList<String> titles, int index) {
        startActivity(open(ChatActivity.class).putStringArrayListExtra("ids", ids)
            .putStringArrayListExtra("titles", titles).putExtra("index", index));
    }

    private void createSession() {
        run(() -> api.post("/api/opencode/session", new JSONObject()), created -> {
            JSONObject session = created instanceof JSONObject ? (JSONObject) created : new JSONObject();
            String id = Net.string(session.opt("id"));
            if (id == null) { showError(0, "セッションを作成できませんでした。"); return; }
            Feedback.success(this);
            ArrayList<String> ids = new ArrayList<>(Collections.singletonList(id));
            ArrayList<String> titles = new ArrayList<>(Collections.singletonList(sessionTitle(session)));
            openChat(ids, titles, 0);
        }, message -> showError(0, message));
    }

    // MARK: Terminal

    private void loadTerminals() {
        run(() -> {
            JSONArray projects = Net.list(api.cachedGet("/api/projects").json, "projects");
            JSONArray kept = new JSONArray();
            try {
                JSONArray all = Net.list(api.get("/api/terminal/sessions"), "sessions");
                for (int i = 0; i < all.length(); i++) {
                    JSONObject o = all.optJSONObject(i);
                    if (o != null && o.optBoolean("persistent") && !o.optBoolean("closed")) kept.put(o);
                }
            } catch (Net.ApiError ignored) { }
            return new JSONArray[]{projects, kept};
        }, result -> { showError(1, null); renderTerminals(result[0], result[1]); }, message -> showError(1, message));
    }

    private void renderTerminals(JSONArray projects, JSONArray kept) {
        LinearLayout pane = panes[1];
        pane.removeAllViews();
        CheckBox keep = new CheckBox(this);
        keep.setText("tmuxで保持する");
        keep.setTextColor(Ui.ink);
        keep.setChecked(persistent);
        keep.setOnCheckedChangeListener((b, checked) -> persistent = checked);
        keep.setPadding(Ui.dp(this, 8), Ui.dp(this, 8), 0, Ui.dp(this, 8));
        LinearLayout keepBox = Ui.column(this);
        keepBox.setPadding(Ui.dp(this, 12), Ui.dp(this, 8), Ui.dp(this, 16), 0);
        keepBox.addView(keep);
        keepBox.addView(Ui.text(this, "保持するとアプリを閉じてもPC側でシェルが残ります。PCにtmuxが必要です。", 13, Ui.muted));
        pane.addView(keepBox);
        if (kept.length() > 0) {
            pane.addView(section("保持中のターミナル"));
            for (int i = 0; i < kept.length(); i++) {
                JSONObject item = kept.optJSONObject(i);
                String id = Net.string(item.opt("id"));
                String title = item.optString("projectName", item.optString("name", "ターミナル"));
                LinearLayout row = listRow(title, item.optString("name", id), true);
                row.setOnClickListener(v -> reattach(id, title));
                if (i > 0) pane.addView(Ui.divider(this));
                pane.addView(row);
            }
        }
        pane.addView(section("プロジェクトで開く"));
        if (projects.length() == 0) pane.addView(empty("プロジェクトがありません"));
        for (int i = 0; i < projects.length(); i++) {
            JSONObject project = projects.optJSONObject(i);
            if (project == null) continue;
            String id = Net.string(project.opt("id"));
            LinearLayout row = listRow(project.optString("name", id), project.optString("path", ""), true);
            boolean available = project.optBoolean("available", true);
            row.setEnabled(available);
            row.setAlpha(available ? 1f : 0.5f);
            row.setOnClickListener(v -> openTerminal(id));
            if (i > 0) pane.addView(Ui.divider(this));
            pane.addView(row);
        }
    }

    private void openTerminal(String projectId) {
        if (opening != null) return;
        opening = projectId;
        boolean keep = persistent;
        Map<String, String> headers = new HashMap<>();
        headers.put("x-devmoter-terminal-entry", "explicit");
        run(() -> {
            try {
                return api.post("/api/terminal/sessions", new JSONObject().put("projectId", projectId).put("persistent", keep), headers);
            } catch (Net.ApiError e) {
                if (e.status == 501) throw new Net.ApiError(0, "PCでtmuxが使えないため保持できません。保持をオフにしてください。");
                throw e;
            }
        }, created -> {
            opening = null;
            JSONObject body = created instanceof JSONObject ? (JSONObject) created : new JSONObject();
            JSONObject session = body.optJSONObject("session");
            String id = session == null ? null : Net.string(session.opt("id"));
            if (id == null) { showError(1, "ターミナルを作成できませんでした。"); return; }
            Feedback.success(this);
            String title = session.optString("projectName", session.optString("name", "ターミナル"));
            startActivity(open(TerminalActivity.class).putExtra("id", id).putExtra("title", title)
                .putExtra("token", body.optString("token", null)).putExtra("persistent", keep));
        }, message -> {
            opening = null;
            showError(1, message);
        });
    }

    private void reattach(String id, String title) {
        Map<String, String> headers = new HashMap<>();
        headers.put("x-devmoter-terminal-entry", "explicit");
        run(() -> api.post("/api/terminal/sessions/" + Net.pathSegment(id) + "/claim", new JSONObject(), headers),
            ok -> startActivity(open(TerminalActivity.class).putExtra("id", id).putExtra("title", title).putExtra("persistent", true)),
            message -> { showError(1, message); loadTerminals(); });
    }

    // MARK: Agents

    static boolean activeRun(String state) {
        return "starting".equals(state) || "running".equals(state) || "waiting_for_approval".equals(state) || "queued".equals(state);
    }

    static String stateLabel(String state) {
        switch (state) {
            case "starting": return "開始中";
            case "running": return "実行中";
            case "waiting_for_approval": return "承認待ち";
            case "queued": return "待機中";
            case "completed": return "完了";
            case "failed": return "失敗";
            case "cancelled": case "canceled": return "停止";
            default: return state;
        }
    }

    private void loadAgents() {
        Net.MAIN.removeCallbacks(agentPoll);
        run(() -> Net.list(api.get("/api/agent-runs"), "runs"), runs -> {
            showError(2, null);
            boolean any = renderAgents(runs);
            Net.MAIN.postDelayed(agentPoll, any ? 3000 : 15000);
        }, message -> { showError(2, message); Net.MAIN.postDelayed(agentPoll, 15000); });
    }

    private boolean renderAgents(JSONArray runs) {
        LinearLayout pane = panes[2];
        pane.removeAllViews();
        boolean anyActive = false;
        if (runs.length() == 0) pane.addView(empty("エージェントの実行はありません"));
        for (int i = 0; i < runs.length(); i++) {
            JSONObject run = runs.optJSONObject(i);
            String id = run == null ? null : Net.string(run.opt("id"));
            if (id == null) continue;
            String state = run.optString("state", "unknown");
            boolean active = activeRun(state);
            anyActive |= active;
            LinearLayout card = Ui.column(this);
            card.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 12));
            LinearLayout head = Ui.row(this);
            head.setGravity(Gravity.TOP);
            TextView task = Ui.text(this, run.optString("task", run.optString("title", id)), 16, Ui.ink);
            task.setMaxLines(2);
            task.setEllipsize(TextUtils.TruncateAt.END);
            head.addView(task, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            TextView badge = Ui.text(this, stateLabel(state), 13, active ? Ui.accent : "failed".equals(state) ? Ui.danger : Ui.muted);
            badge.setPadding(Ui.dp(this, 8), 0, 0, 0);
            head.addView(badge);
            card.addView(head);
            Object failure = run.opt("error");
            if (failure instanceof String && !((String) failure).isEmpty()) card.addView(Ui.text(this, (String) failure, 13, Ui.danger));
            String output = run.optString("output", "");
            if (!output.isEmpty()) {
                TextView out = Ui.text(this, output, 13, Ui.muted);
                out.setMaxLines(4);
                out.setEllipsize(TextUtils.TruncateAt.END);
                card.addView(out, Ui.margins(this, 0, 4, 0, 0));
            }
            boolean waiting = run.has("pendingApproval") && !run.isNull("pendingApproval");
            if (waiting || active) {
                LinearLayout buttons = Ui.row(this);
                if (waiting) {
                    buttons.addView(Ui.button(this, "承認", Ui.PRIMARY, v -> act(id, "approval", "accept")));
                    addGap(buttons);
                    buttons.addView(Ui.button(this, "却下", Ui.DANGER, v -> act(id, "approval", "decline")));
                    addGap(buttons);
                }
                if (active) buttons.addView(Ui.button(this, "停止", Ui.SECONDARY, v -> act(id, "cancel", null)));
                card.addView(buttons, Ui.margins(this, 0, 8, 0, 0));
            }
            if (pane.getChildCount() > 0) pane.addView(Ui.divider(this));
            pane.addView(card);
        }
        return anyActive;
    }

    private void addGap(LinearLayout row) {
        row.addView(new View(this), new LinearLayout.LayoutParams(Ui.dp(this, 8), 1));
    }

    private void act(String id, String action, String decision) {
        run(() -> {
            JSONObject body = new JSONObject();
            if (decision != null) body.put("decision", decision);
            return api.post("/api/agent-runs/" + Net.pathSegment(id) + "/" + action, body);
        }, ok -> {
            if ("accept".equals(decision)) Feedback.success(this); else Feedback.warning(this);
            loadAgents();
        }, message -> showError(2, message));
    }

    // MARK: PC

    private void loadHost() {
        run(() -> {
            JSONArray projects;
            try { projects = Net.list(api.cachedGet("/api/projects").json, "projects"); } catch (Net.ApiError e) { projects = new JSONArray(); }
            Object health = api.get("/api/health");
            return new Object[]{health instanceof JSONObject ? health : new JSONObject(), projects};
        }, result -> { showError(3, null); renderHost((JSONObject) result[0], (JSONArray) result[1]); },
            message -> { showError(3, message); if (panes[3].getChildCount() == 0) renderHost(new JSONObject(), new JSONArray()); });
    }

    private void renderHost(JSONObject health, JSONArray projects) {
        LinearLayout pane = panes[3];
        pane.removeAllViews();
        pane.addView(section("サーバー"));
        pane.addView(fact("接続先", profile.host()));
        String version = Net.string(health.opt("version"));
        if (version != null) pane.addView(fact("バージョン", version));
        JSONObject backends = health.optJSONObject("backends");
        if (backends != null) {
            List<String> keys = new ArrayList<>();
            for (Iterator<String> it = backends.keys(); it.hasNext();) keys.add(it.next());
            Collections.sort(keys);
            for (String key : keys) {
                Object value = backends.opt(key);
                boolean online = value instanceof JSONObject ? ((JSONObject) value).optBoolean("online") : Boolean.TRUE.equals(value);
                LinearLayout row = fact(key, online ? "オンライン" : "オフライン");
                ((TextView) row.getChildAt(1)).setTextColor(online ? Ui.ok : Ui.danger);
                pane.addView(row);
            }
        }
        if (projects.length() > 0) {
            pane.addView(section("プロジェクト"));
            for (int i = 0; i < projects.length(); i++) {
                JSONObject project = projects.optJSONObject(i);
                if (project == null) continue;
                String id = Net.string(project.opt("id"));
                String name = project.optString("name", id);
                LinearLayout row = listRow(name, project.optString("path", ""), true);
                row.setOnClickListener(v -> startActivity(open(FilesActivity.class).putExtra("project", id).putExtra("title", name).putExtra("path", "")));
                if (i > 0) pane.addView(Ui.divider(this));
                pane.addView(row);
            }
        }
        TextView note = Ui.text(this, "PC側でNode.js・OpenCode・ブラウザが動作し、このアプリはその操作だけを行います。", 13, Ui.muted);
        note.setPadding(Ui.dp(this, 16), Ui.dp(this, 24), Ui.dp(this, 16), Ui.dp(this, 24));
        pane.addView(note);
    }

    private LinearLayout fact(String label, String value) {
        LinearLayout row = Ui.row(this);
        row.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), Ui.dp(this, 8));
        row.addView(Ui.text(this, label, 15, Ui.ink), Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        TextView v = Ui.text(this, value, 15, Ui.muted);
        v.setTextIsSelectable(true);
        row.addView(v);
        return row;
    }
}
