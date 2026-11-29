package app.devmoter.fast;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.List;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Home: paired PCs and QR-only pairing. Node.js, OpenCode and browsers run on the PC; this app only drives them. */
public final class MainActivity extends Activity {
    private static final int SCAN_QR = 7;
    private static final Pattern CLAIM = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final Pattern CODE = Pattern.compile("[0-9]{6}");
    private LinearLayout list;
    private AlertDialog pairing;
    private volatile boolean pairingCancelled;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Ui.init(this);
        Net.Connectivity.start(getApplicationContext());
        Feedback.scheduleRefresh(this);

        LinearLayout content = Ui.column(this);
        int pad = Ui.dp(this, 24);
        content.setPadding(pad, Ui.dp(this, 32), pad, pad);

        TextView heading = Ui.text(this, "DevMoter", 28, Ui.ink);
        heading.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        content.addView(heading);
        TextView lead = Ui.text(this, "PCで動くDevMoterをAndroidから操作します。", 15, Ui.muted);
        content.addView(lead, Ui.margins(this, 0, 4, 0, 24));

        content.addView(Ui.label(this, "保存済みのPC"));
        list = Ui.column(this);
        list.setBackground(Ui.shape(Ui.surface, Ui.line, 12, this));
        content.addView(list, Ui.margins(this, 0, 8, 0, 16));

        content.addView(Ui.button(this, "QRコードを読み取る", Ui.PRIMARY,
            v -> startActivityForResult(new Intent(this, QrScannerActivity.class), SCAN_QR)), Ui.margins(this, 0, 0, 0, 32));

        content.addView(Ui.label(this, "PCでの準備"));
        String[] steps = {
            "PCでDevMoterサーバーを起動し、HTTPSの公開URL（例: Tailscale Serve）を用意します。",
            "PCのターミナルで次を実行します。",
            "ターミナルに表示されたQRコードを、上の「QRコードを読み取る」で読み取ります。",
            "Androidに表示された6桁の確認コードを、PCのターミナルに入力して承認します。",
            "承認後はこのPCが一覧に保存され、次回からタップするだけで開けます。"
        };
        for (int i = 0; i < steps.length; i++) {
            LinearLayout row = Ui.row(this);
            row.setGravity(Gravity.TOP);
            TextView number = Ui.text(this, (i + 1) + ".", 15, Ui.muted);
            number.setMinWidth(Ui.dp(this, 24));
            row.addView(number);
            LinearLayout body = Ui.column(this);
            body.addView(Ui.text(this, steps[i], 15, Ui.ink));
            if (i == 1) {
                TextView command = Ui.text(this, "devmoter connect --origin https://<PC名>.<tailnet>.ts.net", 13, Ui.ink);
                command.setTypeface(Ui.mono());
                command.setTextIsSelectable(true);
                command.setPadding(Ui.dp(this, 12), Ui.dp(this, 8), Ui.dp(this, 12), Ui.dp(this, 8));
                command.setBackground(Ui.shape(Ui.surface, Ui.line, 8, this));
                body.addView(command, Ui.margins(this, 0, 8, 0, 0));
            }
            row.addView(body, Ui.fill(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            content.addView(row, Ui.margins(this, 0, 12, 0, 0));
        }
        TextView note = Ui.text(this, "接続はPCのQRコードからだけ行います。アドレスの手入力はできません。", 13, Ui.muted);
        content.addView(note, Ui.margins(this, 0, 24, 0, 0));

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.addView(content);
        Ui.window(this, scroll);
    }

    @Override protected void onResume() {
        super.onResume();
        renderProfiles();
    }

    private void renderProfiles() {
        list.removeAllViews();
        List<Net.Profile> profiles = Net.Profiles.load(this);
        if (profiles.isEmpty()) {
            TextView empty = Ui.text(this, "まだPCがありません。PCでQRコードを表示して読み取ってください。", 15, Ui.muted);
            empty.setPadding(Ui.dp(this, 16), Ui.dp(this, 16), Ui.dp(this, 16), Ui.dp(this, 16));
            list.addView(empty);
            return;
        }
        for (int i = 0; i < profiles.size(); i++) {
            Net.Profile profile = profiles.get(i);
            if (i > 0) list.addView(Ui.divider(this));
            LinearLayout row = Ui.column(this);
            row.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 12));
            row.addView(Ui.text(this, profile.name, 16, Ui.ink));
            TextView origin = Ui.text(this, profile.origin, 13, Ui.muted);
            row.addView(origin);
            Ui.rowBackground(row);
            row.setOnClickListener(v -> {
                Feedback.tap(v);
                startActivity(new Intent(this, ServerActivity.class).putExtra("profile", profile.id));
            });
            row.setOnLongClickListener(v -> { confirmDelete(profile); return true; });
            row.setContentDescription(profile.name + "、長押しで削除");
            list.addView(row);
        }
    }

    private void confirmDelete(Net.Profile profile) {
        new AlertDialog.Builder(this)
            .setTitle(profile.name + " を削除しますか？")
            .setMessage("この端末に保存した接続情報とキャッシュを削除します。PC側のデータは消えません。")
            .setNegativeButton("キャンセル", null)
            .setPositiveButton("削除", (d, w) -> {
                Net.Profiles.remove(this, profile.id);
                Screen.forget(profile.id);
                Feedback.warning(this);
                renderProfiles();
            })
            .show();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != SCAN_QR || result != RESULT_OK || data == null) return;
        Net.PairingLink link = Net.PairingLink.parse(data.getStringExtra("pairing"));
        if (link == null) return;
        String host = link.origin.replaceFirst("^https://", "");
        new AlertDialog.Builder(this)
            .setTitle("このPCに接続しますか？")
            .setMessage(host + "\n\nPCに表示されたQRコードを読み取った場合だけ続けてください。")
            .setNegativeButton("キャンセル", null)
            .setPositiveButton("接続", (d, w) -> pair(link))
            .show();
    }

    /** begin → show 6-digit code → poll redeem until the PC approves (5 minute window). */
    private void pair(Net.PairingLink link) {
        pairingCancelled = false;
        LinearLayout box = Ui.column(this);
        int pad = Ui.dp(this, 24);
        box.setPadding(pad, Ui.dp(this, 16), pad, Ui.dp(this, 8));
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        TextView host = Ui.text(this, link.origin.replaceFirst("^https://", ""), 14, Ui.muted);
        host.setGravity(Gravity.CENTER);
        box.addView(host);
        TextView instruction = Ui.text(this, "", 15, Ui.ink);
        instruction.setGravity(Gravity.CENTER);
        box.addView(instruction, Ui.margins(this, 0, 16, 0, 0));
        TextView code = Ui.text(this, "", 40, Ui.ink);
        code.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));
        code.setLetterSpacing(0.25f);
        code.setGravity(Gravity.CENTER);
        code.setVisibility(View.GONE);
        box.addView(code, Ui.margins(this, 0, 8, 0, 0));
        TextView status = Ui.text(this, "PCに接続しています…", 13, Ui.muted);
        status.setGravity(Gravity.CENTER);
        box.addView(status, Ui.margins(this, 0, 16, 0, 0));
        pairing = new AlertDialog.Builder(this)
            .setTitle("ペアリング")
            .setView(box)
            .setCancelable(false)
            .setNegativeButton("キャンセル", (d, w) -> pairingCancelled = true)
            .show();

        Net.Profile temporary = new Net.Profile("pairing", link.origin, link.origin);
        Net.Api api = new Net.Api(this, temporary, false);
        Net.IO.execute(() -> {
            try {
                Object begun = api.post("/api/mobile-login/begin", new JSONObject().put("token", link.token));
                JSONObject b = begun instanceof JSONObject ? (JSONObject) begun : new JSONObject();
                String claim = b.optString("claim"), shown = b.optString("code");
                if (!CLAIM.matcher(claim).matches() || !CODE.matcher(shown).matches()) throw new Net.ApiError(0, "サーバーの応答が不正です。");
                Net.MAIN.post(() -> {
                    instruction.setText("PCのターミナルにこのコードを入力してください");
                    code.setText(shown);
                    code.setContentDescription(shown.replace("", " ").trim());
                    code.setVisibility(View.VISIBLE);
                    status.setText("PCでの承認を待っています…");
                });
                while (!pairingCancelled && System.currentTimeMillis() < link.expiresAt) {
                    Thread.sleep(2000);
                    if (pairingCancelled) return;
                    Object result = api.post("/api/mobile-login/redeem", new JSONObject().put("claim", claim));
                    if (result instanceof JSONObject && "connected".equals(((JSONObject) result).optString("state"))) {
                        List<Net.StoredCookie> cookies = api.currentCookies();
                        Net.MAIN.post(() -> connected(link, cookies));
                        return;
                    }
                }
                if (!pairingCancelled) Net.MAIN.post(() -> failed(status, "有効期限が切れました。PCで devmoter connect をやり直してください。"));
            } catch (Exception e) {
                String message = e instanceof Net.ApiError ? e.getMessage() : "ペアリングに失敗しました。";
                Net.MAIN.post(() -> failed(status, message));
            }
        });
    }

    private void failed(TextView status, String message) {
        if (pairing == null || !pairing.isShowing()) return;
        Feedback.warning(this);
        status.setTextColor(Ui.danger);
        status.setText(message);
        pairing.getButton(AlertDialog.BUTTON_NEGATIVE).setText("閉じる");
    }

    private void connected(Net.PairingLink link, List<Net.StoredCookie> cookies) {
        if (pairing != null) pairing.dismiss();
        if (pairingCancelled || isFinishing()) return;
        Net.Profile profile = Net.Profiles.upsert(this, link.origin);
        Net.CookieVault.save(this, profile.id, cookies);
        Screen.forget(profile.id);
        Feedback.success(this);
        Feedback.requestPermission(this);
        renderProfiles();
        startActivity(new Intent(this, ServerActivity.class).putExtra("profile", profile.id));
    }

    @Override protected void onDestroy() {
        pairingCancelled = true;
        if (pairing != null) pairing.dismiss();
        super.onDestroy();
    }
}
