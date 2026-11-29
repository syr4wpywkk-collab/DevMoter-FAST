package app.devmoter.fast;

import android.content.Context;
import android.util.TypedValue;
import android.view.Gravity;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Horizontally scrollable key row above the soft keyboard (terminal, code editor, prompt). Keys never take focus. */
final class KeyBar extends HorizontalScrollView {
    interface Target {
        void send(String raw);
        void insert(String text);
        void dismiss();
    }

    static final int SEND = 0, INSERT = 1, CONTROL = 2, DISMISS = 3;

    static final class Key {
        final String title, accessibility, value;
        final int action;
        Key(String title, String accessibility, int action, String value) {
            this.title = title; this.accessibility = accessibility; this.action = action; this.value = value;
        }
    }

    static final Key[] TERMINAL = {
        new Key("esc", "エスケープ", SEND, "\u001b"),
        new Key("tab", "タブ補完", SEND, "\t"),
        new Key("ctrl", "コントロール", CONTROL, null),
        new Key("^C", "中断", SEND, "\u0003"),
        new Key("↑", "上", SEND, "\u001b[A"),
        new Key("↓", "下", SEND, "\u001b[B"),
        new Key("←", "左", SEND, "\u001b[D"),
        new Key("→", "右", SEND, "\u001b[C"),
        new Key("|", "パイプ", INSERT, "|"),
        new Key("~", "チルダ", INSERT, "~"),
        new Key("/", "スラッシュ", INSERT, "/"),
        new Key("-", "ハイフン", INSERT, "-"),
        new Key("&&", "かつ", INSERT, " && "),
        new Key(">", "リダイレクト", INSERT, ">"),
        new Key("$", "ドル", INSERT, "$"),
        new Key("^D", "入力終了", SEND, "\u0004"),
        new Key("^L", "画面クリア", SEND, "\u000c"),
        new Key("⌄", "キーボードを閉じる", DISMISS, null)
    };

    static final Key[] CODE = {
        new Key("tab", "インデント", INSERT, "    "),
        new Key("{", "波括弧", INSERT, "{"),
        new Key("}", "閉じ波括弧", INSERT, "}"),
        new Key("(", "括弧", INSERT, "("),
        new Key(")", "閉じ括弧", INSERT, ")"),
        new Key("[", "角括弧", INSERT, "["),
        new Key("]", "閉じ角括弧", INSERT, "]"),
        new Key("<", "小なり", INSERT, "<"),
        new Key(">", "大なり", INSERT, ">"),
        new Key("=", "イコール", INSERT, "="),
        new Key(";", "セミコロン", INSERT, ";"),
        new Key("\"", "ダブルクォート", INSERT, "\""),
        new Key("'", "シングルクォート", INSERT, "'"),
        new Key("`", "バッククォート", INSERT, "`"),
        new Key("#", "シャープ", INSERT, "#"),
        new Key("⌄", "キーボードを閉じる", DISMISS, null)
    };

    static final Key[] PROMPT = {
        new Key("/", "スラッシュコマンド", INSERT, "/"),
        new Key("@", "参照", INSERT, "@"),
        new Key("`", "バッククォート", INSERT, "`"),
        new Key("```", "コードブロック", INSERT, "```"),
        new Key("改行", "改行", INSERT, "\n"),
        new Key("⌄", "キーボードを閉じる", DISMISS, null)
    };

    private final Target target;
    private boolean controlArmed;
    private TextView controlButton;

    KeyBar(Context context, Key[] keys, Target target) {
        super(context);
        this.target = target;
        setHorizontalScrollBarEnabled(false);
        setBackgroundColor(Ui.surface);
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        int pad = Ui.dp(context, 4);
        row.setPadding(pad, pad, pad, pad);
        for (Key key : keys) {
            TextView button = new TextView(context);
            button.setText(key.title);
            button.setContentDescription(key.accessibility);
            button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            button.setTypeface(Ui.mono());
            button.setTextColor(Ui.ink);
            button.setGravity(Gravity.CENTER);
            button.setMinWidth(Ui.dp(context, 44));
            button.setMinHeight(Ui.dp(context, 40));
            button.setPadding(Ui.dp(context, 12), 0, Ui.dp(context, 12), 0);
            button.setBackground(Ui.shape(Ui.paper, Ui.line, 6, context));
            button.setFocusable(false);
            button.setOnClickListener(v -> { Feedback.tap(v); press(key); });
            if (key.action == CONTROL) controlButton = button;
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, Ui.dp(context, 40));
            params.setMargins(pad, 0, pad, 0);
            row.addView(button, params);
        }
        addView(row);
    }

    private void press(Key key) {
        switch (key.action) {
            case CONTROL: controlArmed = !controlArmed; refreshControl(); break;
            case SEND: target.send(key.value); break;
            case INSERT: target.insert(key.value); break;
            default: target.dismiss(); break;
        }
    }

    /** With Ctrl armed, a typed letter becomes its control byte (a→0x01 …). */
    String consumeControl(String text) {
        if (!controlArmed || text == null || text.length() != 1) return null;
        char c = Character.toLowerCase(text.charAt(0));
        String mapped = null;
        if (c >= 'a' && c <= 'z') mapped = String.valueOf((char) (c - 0x60));
        else if (c == '[') mapped = "\u001b";
        else if (c == '\\') mapped = "\u001c";
        else if (c == ']') mapped = "\u001d";
        else if (c == ' ') mapped = "\u0000";
        controlArmed = false;
        refreshControl();
        return mapped;
    }

    private void refreshControl() {
        if (controlButton == null) return;
        controlButton.setBackground(Ui.shape(controlArmed ? Ui.accent : Ui.paper, controlArmed ? 0 : Ui.line, 6, getContext()));
        controlButton.setTextColor(controlArmed ? Ui.onAccent : Ui.ink);
        controlButton.setSelected(controlArmed);
    }
}
