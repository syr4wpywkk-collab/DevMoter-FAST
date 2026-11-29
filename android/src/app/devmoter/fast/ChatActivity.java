package app.devmoter.fast;

import android.os.Bundle;
import android.text.Editable;
import android.text.TextWatcher;
import android.text.method.LinkMovementMethod;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

/** Native chat for one OpenCode session: transcript, prompt, stop, permission and question replies, swipe to neighbours. */
public final class ChatActivity extends Screen {
    private static final Map<String, String> DRAFTS = new HashMap<>();
    private static final int USER = 0, ASSISTANT = 1, REASONING = 2, TOOL = 3, NOTICE = 4;

    static final class Item {
        final String id, text;
        final int kind;
        Item(String id, int kind, String text) { this.id = id; this.kind = kind; this.text = text; }
        @Override public boolean equals(Object o) {
            return o instanceof Item && ((Item) o).id.equals(id) && ((Item) o).kind == kind && ((Item) o).text.equals(text);
        }
        @Override public int hashCode() { return Objects.hash(id, kind, text); }
    }

    private ArrayList<String> ids, titles;
    private int index;
    private String sessionId, base;
    private final List<Item> items = new ArrayList<>();
    private final Map<String, View> rows = new HashMap<>();
    private LinearLayout transcript, pending;
    private ScrollView scroll;
    private ProgressBar working;
    private TextView error, offline, stop;
    private EditText draft;
    private TextView send;
    private boolean idle = true, sending, visible;
    private JSONObject permission, question;
    private final Map<Integer, Set<String>> answers = new HashMap<>();
    private final Map<Integer, String> customAnswers = new HashMap<>();
    private final Runnable poll = this::refresh;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (profile == null) return;
        ids = getIntent().getStringArrayListExtra("ids");
        titles = getIntent().getStringArrayListExtra("titles");
        index = getIntent().getIntExtra("index", 0);
        if (ids == null || ids.isEmpty() || index < 0 || index >= ids.size()) { finish(); return; }
        sessionId = ids.get(index);
        base = "/api/opencode/session/" + Net.pathSegment(sessionId);

        scaffold(titles.get(index), true);
        stop = action("停止", v -> interrupt());
        stop.setTextColor(Ui.danger);
        stop.setVisibility(View.GONE);
        TextView previous = action("前", v -> switchTo(index - 1));
        previous.setContentDescription("前のセッション");
        previous.setEnabled(index > 0);
        previous.setAlpha(index > 0 ? 1f : 0.4f);
        TextView next = action("次", v -> switchTo(index + 1));
        next.setContentDescription("次のセッション");
        next.setEnabled(index + 1 < ids.size());
        next.setAlpha(index + 1 < ids.size() ? 1f : 0.4f);

        scroll = new ScrollView(this);
        LinearLayout body = Ui.column(this);
        int pad = Ui.dp(this, 16);
        body.setPadding(pad, pad / 2, pad, pad);
        offline = Ui.text(this, "", 13, Ui.muted);
        offline.setVisibility(View.GONE);
        body.addView(offline);
        transcript = Ui.column(this);
        body.addView(transcript);
        working = new ProgressBar(this);
        working.setIndeterminate(true);
        working.setVisibility(View.GONE);
        body.addView(working, new LinearLayout.LayoutParams(Ui.dp(this, 24), Ui.dp(this, 24)));
        scroll.addView(body);
        installSwipe();
        root.addView(scroll, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        root.addView(Ui.divider(this));
        LinearLayout composer = Ui.column(this);
        composer.setPadding(pad, Ui.dp(this, 8), pad, Ui.dp(this, 8));
        composer.setBackgroundColor(Ui.paper);
        pending = Ui.column(this);
        composer.addView(pending);
        error = Ui.text(this, "", 13, Ui.danger);
        error.setVisibility(View.GONE);
        composer.addView(error);
        LinearLayout input = Ui.row(this);
        input.setGravity(Gravity.BOTTOM);
        draft = new EditText(this);
        draft.setHint("指示を入力");
        draft.setTextColor(Ui.ink);
        draft.setHintTextColor(Ui.muted);
        draft.setMinLines(1);
        draft.setMaxLines(6);
        draft.setBackground(Ui.shape(Ui.surface, Ui.line, 20, this));
        draft.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), Ui.dp(this, 8));
        String kept = DRAFTS.get(sessionId);
        if (kept != null) draft.setText(kept);
        draft.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int a, int b, int c) { }
            @Override public void onTextChanged(CharSequence s, int a, int b, int c) { }
            @Override public void afterTextChanged(Editable s) {
                if (s.length() == 0) DRAFTS.remove(sessionId); else DRAFTS.put(sessionId, s.toString());
                updateSend();
            }
        });
        input.addView(draft, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        send = Ui.link(this, "送信", v -> send());
        send.setContentDescription("送信");
        input.addView(send);
        composer.addView(input);
        root.addView(composer);
        root.addView(new KeyBar(this, KeyBar.PROMPT, new KeyBar.Target() {
            @Override public void send(String raw) { }
            @Override public void insert(String text) {
                String value = text;
                if ("```".equals(text)) {
                    String current = draft.getText().toString();
                    value = current.isEmpty() || current.endsWith("\n") ? "```\n" : "\n```\n";
                }
                int at = Math.max(0, draft.getSelectionStart());
                draft.getText().insert(at, value);
                draft.requestFocus();
            }
            @Override public void dismiss() { hideKeyboard(); }
        }));
        Ui.window(this, root);
        updateSend();
        Object cached = api.cached(base + "/context");
        if (cached != null) apply(cached);
    }

    private void installSwipe() {
        GestureDetector detector = new GestureDetector(this, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onFling(MotionEvent start, MotionEvent end, float vx, float vy) {
                if (start == null) return false;
                float dx = end.getX() - start.getX(), dy = end.getY() - start.getY();
                if (Math.abs(dx) < Ui.dp(ChatActivity.this, 90) || Math.abs(dx) < Math.abs(dy) * 2) return false;
                switchTo(dx < 0 ? index + 1 : index - 1);
                return true;
            }
        });
        scroll.setOnTouchListener((v, event) -> { detector.onTouchEvent(event); return false; });
    }

    private void switchTo(int target) {
        if (target < 0 || target >= ids.size()) return;
        Feedback.tap(scroll);
        startActivity(open(ChatActivity.class).putStringArrayListExtra("ids", ids)
            .putStringArrayListExtra("titles", titles).putExtra("index", target));
        overridePendingTransition(0, 0);
        finish();
    }

    private void hideKeyboard() {
        InputMethodManager imm = getSystemService(InputMethodManager.class);
        if (imm != null) imm.hideSoftInputFromWindow(draft.getWindowToken(), 0);
    }

    private void updateSend() {
        boolean enabled = !sending && !draft.getText().toString().trim().isEmpty();
        send.setEnabled(enabled);
        send.setAlpha(enabled ? 1f : 0.4f);
    }

    @Override protected void onResume() {
        super.onResume();
        visible = true;
        refresh();
    }

    @Override protected void onPause() {
        visible = false;
        Net.MAIN.removeCallbacks(poll);
        super.onPause();
    }

    private void schedule() {
        Net.MAIN.removeCallbacks(poll);
        if (visible) Net.MAIN.postDelayed(poll, idle && permission == null && question == null ? 8000 : 1000);
    }

    private void refresh() {
        Net.MAIN.removeCallbacks(poll);
        run(() -> {
            Net.Cached result = api.cachedGet(base + "/context");
            JSONObject perm = null, ask = null;
            if (result.cachedAt == null) {
                try { perm = Net.list(api.get(base + "/permission"), "permissions").optJSONObject(0); } catch (Net.ApiError ignored) { }
                try { ask = Net.list(api.get(base + "/question"), "questions").optJSONObject(0); } catch (Net.ApiError ignored) { }
            }
            return new Object[]{result, perm, ask};
        }, result -> {
            Net.Cached cached = (Net.Cached) result[0];
            apply(cached.json);
            offline.setText(cached.cachedAt == null ? "" : "オフライン表示（" + Ui.relative(cached.cachedAt) + "に保存）");
            offline.setVisibility(cached.cachedAt == null ? View.GONE : View.VISIBLE);
            if (cached.cachedAt == null) {
                JSONObject nextPermission = (JSONObject) result[1];
                JSONObject next = (JSONObject) result[2];
                boolean changed = !Objects.equals(id(nextPermission), id(permission));
                if (!Objects.equals(id(next), id(question))) { answers.clear(); customAnswers.clear(); changed = true; }
                permission = nextPermission;
                question = next;
                if (changed) renderPending();
                showError(null);
            }
            schedule();
        }, message -> { showError(message); schedule(); });
    }

    private static String id(JSONObject o) { return o == null ? null : Net.string(o.opt("id")); }

    private void showError(String message) {
        error.setText(message == null ? "" : message);
        error.setVisibility(message == null || message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void apply(Object context) {
        List<Item> parsed = new ArrayList<>();
        JSONArray list = Net.list(context, "context");
        for (int i = 0; i < list.length(); i++) {
            JSONObject entry = list.optJSONObject(i);
            if (entry == null) continue;
            String id = Net.string(entry.opt("id"));
            if (id == null) id = "item-" + i;
            String type = entry.optString("type");
            if ("user".equals(type)) {
                String text = entry.optString("text", "");
                if (!text.isEmpty()) parsed.add(new Item(id, USER, text));
            } else if ("assistant".equals(type)) {
                JSONArray content = Net.list(entry.opt("content"), null);
                for (int p = 0; p < content.length(); p++) {
                    JSONObject part = content.optJSONObject(p);
                    if (part == null) continue;
                    String partId = id + "-" + p, kind = part.optString("type");
                    if ("text".equals(kind) && !part.optString("text").isEmpty()) parsed.add(new Item(partId, ASSISTANT, part.optString("text")));
                    else if ("reasoning".equals(kind) && !part.optString("text").isEmpty()) parsed.add(new Item(partId, REASONING, part.optString("text")));
                    else if ("tool".equals(kind)) {
                        String name = part.optString("tool", part.optString("name", "tool"));
                        JSONObject state = part.optJSONObject("state");
                        String status = state != null ? state.optString("status", "") : part.optString("status", "");
                        parsed.add(new Item(partId, TOOL, status.isEmpty() ? name : name + "（" + status + "）"));
                    }
                }
                Object failure = entry.opt("error");
                if (failure != null && failure != JSONObject.NULL) {
                    String message = failure instanceof JSONObject ? ((JSONObject) failure).optString("message", "エラーが発生しました")
                        : failure instanceof String ? (String) failure : "エラーが発生しました";
                    parsed.add(new Item(id + "-error", NOTICE, message));
                }
            }
        }
        JSONObject last = list.optJSONObject(list.length() - 1);
        boolean nowIdle = last == null || "idle".equals(last.optString("type"));
        if (!parsed.equals(items)) render(parsed);
        idle = nowIdle;
        working.setVisibility(idle ? View.GONE : View.VISIBLE);
        stop.setVisibility(idle ? View.GONE : View.VISIBLE);
    }

    /** Only rows whose text changed are rebuilt; unchanged rows keep their layout. */
    private void render(List<Item> parsed) {
        boolean atBottom = !scroll.canScrollVertically(1) || items.isEmpty();
        Map<String, View> keep = new HashMap<>();
        transcript.removeAllViews();
        for (Item item : parsed) {
            String key = item.id + ":" + item.kind + ":" + item.text.hashCode();
            View row = rows.get(key);
            if (row == null) row = row(item);
            if (row.getParent() != null) ((ViewGroup) row.getParent()).removeView(row);
            keep.put(key, row);
            transcript.addView(row);
        }
        rows.clear();
        rows.putAll(keep);
        items.clear();
        items.addAll(parsed);
        if (atBottom) scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
    }

    private View row(Item item) {
        LinearLayout.LayoutParams params = Ui.margins(this, 0, 6, 0, 6);
        TextView view = Ui.text(this, item.text, 15, Ui.ink);
        view.setTextIsSelectable(true);
        switch (item.kind) {
            case USER:
                LinearLayout line = Ui.row(this);
                line.setGravity(Gravity.END);
                view.setPadding(Ui.dp(this, 12), Ui.dp(this, 8), Ui.dp(this, 12), Ui.dp(this, 8));
                view.setBackground(Ui.shape((Ui.accent & 0x00FFFFFF) | 0x26000000, 0, 12, this));
                line.setPadding(Ui.dp(this, 40), 0, 0, 0);
                line.addView(view);
                line.setLayoutParams(params);
                return line;
            case ASSISTANT:
                view.setText(Markdown.render(item.text));
                view.setMovementMethod(LinkMovementMethod.getInstance());
                break;
            case REASONING:
                view.setText("思考 ▸");
                view.setTextSize(13);
                view.setTextColor(Ui.muted);
                view.setTextIsSelectable(false);
                view.setOnClickListener(v -> {
                    boolean open = view.getTag() == null;
                    view.setTag(open ? Boolean.TRUE : null);
                    view.setText(open ? "思考 ▾\n" + item.text : "思考 ▸");
                });
                break;
            case TOOL:
                view.setTextSize(12);
                view.setTypeface(Ui.mono());
                view.setTextColor(Ui.muted);
                break;
            default:
                view.setTextSize(13);
                view.setTextColor(Ui.danger);
                break;
        }
        view.setLayoutParams(params);
        return view;
    }

    private void renderPending() {
        pending.removeAllViews();
        if (permission != null) {
            String action = permission.optString("action", permission.optString("permission", "操作"));
            JSONArray resources = permission.optJSONArray("resources");
            if (resources == null) resources = permission.optJSONArray("patterns");
            StringBuilder summary = new StringBuilder(action);
            if (resources != null && resources.length() > 0) {
                summary.append(": ");
                for (int i = 0; i < Math.min(3, resources.length()); i++) summary.append(i > 0 ? ", " : "").append(resources.optString(i));
            }
            pending.addView(Ui.text(this, "承認待ち: " + summary, 13, Ui.ink));
            LinearLayout buttons = Ui.row(this);
            String id = Net.string(permission.opt("id"));
            buttons.addView(Ui.button(this, "一度だけ許可", Ui.PRIMARY, v -> reply(id, "once")));
            gap(buttons);
            buttons.addView(Ui.button(this, "常に許可", Ui.SECONDARY, v -> reply(id, "always")));
            gap(buttons);
            buttons.addView(Ui.button(this, "拒否", Ui.DANGER, v -> reply(id, "reject")));
            HorizontalScrollView wrap = new HorizontalScrollView(this);
            wrap.addView(buttons);
            pending.addView(wrap, Ui.margins(this, 0, 8, 0, 8));
        }
        if (question != null) renderQuestion();
    }

    private void renderQuestion() {
        JSONArray questions = Net.list(question.opt("questions"), null);
        for (int i = 0; i < questions.length(); i++) {
            JSONObject q = questions.optJSONObject(i);
            if (q == null) continue;
            final int index = i;
            boolean multiple = q.optBoolean("multiple", false);
            if (!q.optString("header").isEmpty()) pending.addView(Ui.label(this, q.optString("header")));
            pending.addView(Ui.text(this, q.optString("question"), 13, Ui.ink));
            LinearLayout options = Ui.row(this);
            JSONArray list = Net.list(q.opt("options"), null);
            for (int o = 0; o < list.length(); o++) {
                JSONObject option = list.optJSONObject(o);
                String label = option == null ? null : option.optString("label", null);
                if (label == null) continue;
                Set<String> chosen = answers.get(index);
                boolean selected = chosen != null && chosen.contains(label);
                options.addView(Ui.button(this, label, selected ? Ui.PRIMARY : Ui.SECONDARY, v -> {
                    Set<String> set = multiple && answers.containsKey(index) ? new LinkedHashSet<>(answers.get(index)) : new LinkedHashSet<>();
                    if (selected) set.remove(label); else set.add(label);
                    answers.put(index, set);
                    renderPending();
                }));
                gap(options);
            }
            HorizontalScrollView wrap = new HorizontalScrollView(this);
            wrap.addView(options);
            pending.addView(wrap, Ui.margins(this, 0, 4, 0, 4));
            if (q.optBoolean("custom", true)) {
                EditText custom = new EditText(this);
                custom.setHint("自由に回答");
                custom.setTextColor(Ui.ink);
                custom.setHintTextColor(Ui.muted);
                custom.setTextSize(13);
                String typed = customAnswers.get(index);
                if (typed != null) custom.setText(typed);
                custom.addTextChangedListener(new TextWatcher() {
                    @Override public void beforeTextChanged(CharSequence s, int a, int b, int c) { }
                    @Override public void onTextChanged(CharSequence s, int a, int b, int c) { }
                    @Override public void afterTextChanged(Editable s) { customAnswers.put(index, s.toString()); }
                });
                pending.addView(custom);
            }
        }
        LinearLayout buttons = Ui.row(this);
        String id = Net.string(question.opt("id"));
        buttons.addView(Ui.button(this, "回答する", Ui.PRIMARY, v -> answer(id, questions)));
        gap(buttons);
        buttons.addView(Ui.button(this, "拒否", Ui.DANGER, v -> rejectQuestion(id)));
        pending.addView(buttons, Ui.margins(this, 0, 8, 0, 8));
    }

    private void gap(LinearLayout row) { row.addView(new View(this), new LinearLayout.LayoutParams(Ui.dp(this, 8), 1)); }

    private JSONArray answerList(int index, JSONArray questions) {
        JSONArray out = new JSONArray();
        Set<String> selected = answers.get(index);
        String typed = customAnswers.get(index) == null ? "" : customAnswers.get(index).trim();
        JSONObject q = questions.optJSONObject(index);
        boolean multiple = q != null && q.optBoolean("multiple", false);
        if (!typed.isEmpty() && !multiple) return out.put(typed);
        if (selected != null) for (String s : selected) out.put(s);
        if (!typed.isEmpty()) out.put(typed);
        return out;
    }

    private void answer(String id, JSONArray questions) {
        JSONArray body = new JSONArray();
        for (int i = 0; i < questions.length(); i++) {
            JSONArray list = answerList(i, questions);
            if (list.length() == 0) { showError("すべての質問に回答してください。"); return; }
            body.put(list);
        }
        run(() -> api.post(base + "/question/" + Net.pathSegment(id) + "/reply", new JSONObject().put("answers", body)), ok -> {
            Feedback.success(this);
            question = null; answers.clear(); customAnswers.clear();
            renderPending();
            refresh();
        }, this::showError);
    }

    private void rejectQuestion(String id) {
        run(() -> api.post(base + "/question/" + Net.pathSegment(id) + "/reject", new JSONObject()), ok -> {
            Feedback.warning(this);
            question = null; answers.clear(); customAnswers.clear();
            renderPending();
            refresh();
        }, this::showError);
    }

    private void reply(String id, String decision) {
        run(() -> api.post(base + "/permission/" + Net.pathSegment(id) + "/reply", new JSONObject().put("decision", decision)), ok -> {
            if ("reject".equals(decision)) Feedback.warning(this); else Feedback.success(this);
            permission = null;
            renderPending();
            refresh();
        }, this::showError);
    }

    private void send() {
        String text = draft.getText().toString().trim();
        if (text.isEmpty() || sending) return;
        sending = true;
        updateSend();
        run(() -> api.post(base + "/prompt", new JSONObject().put("text", text)), ok -> {
            sending = false;
            Feedback.tap(send);
            draft.setText("");
            idle = false;
            List<Item> next = new ArrayList<>(items);
            next.add(new Item("local-" + UUID.randomUUID(), USER, text));
            render(next);
            scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
            refresh();
        }, message -> { sending = false; updateSend(); showError(message); });
    }

    private void interrupt() {
        run(() -> api.post(base + "/interrupt", new JSONObject()), ok -> { Feedback.warning(this); refresh(); }, this::showError);
    }
}
