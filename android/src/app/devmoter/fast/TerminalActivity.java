package app.devmoter.fast;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.os.Bundle;
import android.view.Choreographer;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.TextView;
import java.net.URL;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONObject;

/** PC terminal over the authenticated WebSocket: resume after seq, exponential reconnect, frame-paced rendering. */
public final class TerminalActivity extends Screen implements TerminalView.Host {
    private String id, token, base;
    private boolean persistent, stopped;
    private TerminalView terminal;
    private TextView state;
    private KeyBar keys;
    private volatile WebSocket socket;
    private volatile long lastSeq;
    private int cols = 80, rows = 24;
    private final StringBuilder pending = new StringBuilder();
    private boolean frameScheduled;
    private Thread worker;
    private final java.util.concurrent.ExecutorService sender = java.util.concurrent.Executors.newSingleThreadExecutor();

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (profile == null) return;
        id = getIntent().getStringExtra("id");
        token = getIntent().getStringExtra("token");
        persistent = getIntent().getBooleanExtra("persistent", false);
        if (id == null) { finish(); return; }
        base = "/api/terminal/sessions/" + Net.pathSegment(id);
        Ui.init(this);
        scaffold(getIntent().getStringExtra("title"), true);
        root.setBackgroundColor(Ui.terminalBg);
        bar.setBackgroundColor(Ui.paper);
        action("コピー", v -> copy());
        state = Ui.text(this, "接続しています…", 13, Ui.muted);
        state.setPadding(Ui.dp(this, 16), Ui.dp(this, 4), Ui.dp(this, 16), Ui.dp(this, 4));
        state.setBackgroundColor(Ui.paper);
        root.addView(state);
        terminal = new TerminalView(this, this);
        int pad = Ui.dp(this, 4);
        terminal.setPadding(pad, pad, pad, pad);
        root.addView(terminal, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        keys = new KeyBar(this, KeyBar.TERMINAL, new KeyBar.Target() {
            @Override public void send(String raw) {
                if (terminal.screen.appCursorKeys && raw.startsWith("\u001b[") && raw.length() == 3) raw = "\u001bO" + raw.charAt(2);
                input(raw);
            }
            @Override public void insert(String text) { input(text); }
            @Override public void dismiss() {
                InputMethodManager imm = getSystemService(InputMethodManager.class);
                if (imm != null) imm.hideSoftInputFromWindow(terminal.getWindowToken(), 0);
            }
        });
        root.addView(keys);
        Ui.window(this, root);
        worker = new Thread(this::loop, "terminal-socket");
        worker.start();
    }

    private Map<String, String> tokenHeaders() {
        Map<String, String> headers = new HashMap<>();
        if (token != null && !token.isEmpty()) headers.put("x-devmoter-terminal-token", token);
        return headers;
    }

    private void status(String text) { Net.MAIN.post(() -> { if (!destroyed) { state.setText(text); state.setVisibility(text.isEmpty() ? View.GONE : View.VISIBLE); } }); }

    private void loop() {
        int attempt = 0;
        while (!stopped) {
            try {
                Object grant = api.post(base + "/socket-ticket", new JSONObject(), tokenHeaders());
                String ticket = grant instanceof JSONObject ? ((JSONObject) grant).optString("ticket", "") : "";
                if (ticket.isEmpty()) throw new Net.ApiError(0, "接続チケットを取得できません。");
                URL url = api.resolve(base + "/socket?after=" + lastSeq);
                WebSocket ws = WebSocket.connect(url, Arrays.asList("devmoter-terminal.v1", "devmoter-ticket." + ticket), api.originHeader(), api.cookieHeader(url));
                socket = ws;
                attempt = 0;
                status("");
                Net.Connectivity.reachedServer();
                sendResize();
                ws.listen(text -> {
                    try {
                        JSONObject item = new JSONObject(text);
                        if (item.has("seq")) {
                            long seq = item.optLong("seq");
                            if (seq <= lastSeq) return;
                            lastSeq = seq;
                        }
                        String data = item.optString("data", null);
                        if (data != null) enqueue(data);
                    } catch (Exception ignored) { }
                });
            } catch (WebSocket.Closed closed) {
                if (closed.code == 1000) { status("ターミナルは終了しました"); return; }
                if (closed.code == 1008) { status("このデバイスでは利用できません"); return; }
            } catch (Net.ApiError e) {
                if (e.unauthorized() || e.status == 404) {
                    status(e.status == 404 ? "ターミナルは終了しました" : e.getMessage());
                    if (e.unauthorized()) Net.MAIN.post(this::unauthorized);
                    return;
                }
                status(e.getMessage());
            } catch (Exception e) {
                if (stopped) return;
            } finally { socket = null; }
            if (stopped) return;
            attempt++;
            long delay = Math.min(30_000L, 500L << Math.min(attempt, 6));
            status("再接続しています…（" + attempt + "回目）");
            try { Thread.sleep(delay); } catch (InterruptedException e) { return; }
        }
    }

    private void enqueue(String data) {
        synchronized (pending) { pending.append(data); }
        Net.MAIN.post(this::scheduleFrame);
    }

    private void scheduleFrame() {
        if (frameScheduled || destroyed) return;
        frameScheduled = true;
        Choreographer.getInstance().postFrameCallback(t -> flush());
    }

    /** Parses at most 64 KiB per frame so bursts of output never block the UI. */
    private void flush() {
        frameScheduled = false;
        String chunk;
        boolean more;
        synchronized (pending) {
            int end = pending.length() > 96 * 1024 ? 64 * 1024 : pending.length();
            if (end > 0 && end < pending.length() && Character.isHighSurrogate(pending.charAt(end - 1))) end--;
            chunk = pending.substring(0, end);
            pending.delete(0, end);
            more = pending.length() > 0;
        }
        if (!chunk.isEmpty()) {
            terminal.screen.feed(chunk);
            terminal.followBottom();
            terminal.invalidate();
        }
        if (more) scheduleFrame();
    }

    @Override public void input(String data) {
        String value = data;
        if (keys != null) {
            String control = keys.consumeControl(data);
            if (control != null) value = control;
        }
        terminal.followBottom();
        final String payload = value;
        WebSocket ws = socket;
        sender.execute(() -> {
            try {
                if (ws != null) { ws.send(new JSONObject().put("type", "input").put("data", payload).toString()); return; }
            } catch (Exception ignored) { }
            try { api.post(base + "/input", new JSONObject().put("data", payload), tokenHeaders()); } catch (Exception ignored) { }
        });
    }

    @Override public void resized(int cols, int rows) {
        this.cols = cols; this.rows = rows;
        sender.execute(this::sendResize);
    }

    private void sendResize() {
        WebSocket ws = socket;
        if (ws == null) return;
        try { ws.send(new JSONObject().put("type", "resize").put("cols", cols).put("rows", rows).toString()); } catch (Exception ignored) { }
    }

    private void copy() {
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        if (clipboard == null) return;
        clipboard.setPrimaryClip(ClipData.newPlainText("terminal", terminal.screen.text()));
        Feedback.success(this);
        status("画面の内容をコピーしました");
        Net.MAIN.postDelayed(() -> status(socket == null ? "再接続しています…" : ""), 1500);
    }

    @Override protected void onDestroy() {
        stopped = true;
        WebSocket ws = socket;
        if (ws != null) ws.close();
        if (worker != null) worker.interrupt();
        sender.shutdown();
        if (!persistent && api != null) {
            Map<String, String> headers = tokenHeaders();
            Net.IO.execute(() -> { try { api.delete(base, headers); } catch (Exception ignored) { } });
        }
        super.onDestroy();
    }
}
