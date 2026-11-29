package app.devmoter.fast;

import android.os.Bundle;
import android.text.Editable;
import android.text.InputType;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.method.LinkMovementMethod;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.HorizontalScrollView;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Native code viewer/editor: monospace, no autocorrect, indentation kept on newline, light syntax colors. Markdown files are writable. */
public final class CodeActivity extends Screen {
    private static final Pattern KEYWORDS = Pattern.compile("\\b(function|const|let|var|return|if|else|for|while|import|export|from|class|new|async|await|try|catch|throw|def|self|None|True|False|true|false|null|undefined|public|private|static|final|void|int|string|struct|enum|switch|case|break|continue|package|func|fn|use|mod|impl|type|interface)\\b");
    private static final Pattern STRINGS = Pattern.compile("\"(?:[^\"\\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\\n]|\\\\.)*'|`[^`]*`");
    private static final Pattern COMMENTS = Pattern.compile("//[^\\n]*|#[^\\n]*|/\\*[\\s\\S]*?\\*/");
    private static final Pattern HEADINGS = Pattern.compile("(?m)^#{1,6} .*$");

    private String project, path, endpoint, language = "text", saved = "";
    private EditText editor;
    private TextView preview, status, save, toggle;
    private ScrollView previewScroll;
    private View editorScroll;
    private boolean writable, cachedView, highlighting, showingPreview, loaded;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (profile == null) return;
        project = getIntent().getStringExtra("project");
        path = getIntent().getStringExtra("path");
        if (project == null || path == null) { finish(); return; }
        endpoint = "/api/projects/" + Net.pathSegment(project) + "/preview?path=" + Net.query(path);
        String ext = path.contains(".") ? path.substring(path.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT) : "";
        writable = "md".equals(ext) || "markdown".equals(ext);

        scaffold(path.substring(path.lastIndexOf('/') + 1), true);
        if (writable) {
            toggle = action("プレビュー", v -> togglePreview());
            save = action("保存", v -> save());
        }
        status = Ui.text(this, "", 13, Ui.muted);
        status.setPadding(Ui.dp(this, 16), Ui.dp(this, 4), Ui.dp(this, 16), Ui.dp(this, 4));
        root.addView(status);

        editor = new EditText(this);
        editor.setTypeface(Ui.mono());
        editor.setTextSize(13);
        editor.setTextColor(Ui.ink);
        editor.setBackground(null);
        editor.setGravity(Gravity.TOP | Gravity.START);
        editor.setHorizontallyScrolling(true);
        editor.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        editor.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), Ui.dp(this, 16));
        editor.addTextChangedListener(new TextWatcher() {
            private int newlineAt = -1;
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                newlineAt = count == 1 && before == 0 && s.charAt(start) == '\n' ? start : -1;
            }
            @Override public void afterTextChanged(Editable s) {
                if (highlighting) return;
                if (newlineAt >= 0) {
                    int lineStart = newlineAt;
                    while (lineStart > 0 && s.charAt(lineStart - 1) != '\n') lineStart--;
                    int end = lineStart;
                    while (end < newlineAt && (s.charAt(end) == ' ' || s.charAt(end) == '\t')) end++;
                    int at = newlineAt;
                    newlineAt = -1;
                    if (end > lineStart) s.insert(at + 1, s.subSequence(lineStart, end).toString());
                }
                updateDirty();
                Net.MAIN.removeCallbacks(highlight);
                Net.MAIN.postDelayed(highlight, 250);
            }
        });
        HorizontalScrollView horizontal = new HorizontalScrollView(this);
        horizontal.setFillViewport(true);
        horizontal.addView(editor, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT));
        ScrollView vertical = new ScrollView(this);
        vertical.setFillViewport(true);
        vertical.addView(horizontal);
        editorScroll = vertical;
        root.addView(vertical, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        preview = Ui.text(this, "", 15, Ui.ink);
        preview.setMovementMethod(LinkMovementMethod.getInstance());
        preview.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), Ui.dp(this, 16));
        previewScroll = new ScrollView(this);
        previewScroll.addView(preview);
        previewScroll.setVisibility(View.GONE);
        root.addView(previewScroll, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        if (writable) root.addView(new KeyBar(this, KeyBar.CODE, new KeyBar.Target() {
            @Override public void send(String raw) { }
            @Override public void insert(String text) { if (!loaded) return; editor.getText().replace(Math.max(0, editor.getSelectionStart()), Math.max(0, editor.getSelectionEnd()), text); }
            @Override public void dismiss() {
                InputMethodManager imm = getSystemService(InputMethodManager.class);
                if (imm != null) imm.hideSoftInputFromWindow(editor.getWindowToken(), 0);
            }
        }));
        Ui.window(this, root);
        setEditable(false);
        Object cached = api.cached(endpoint);
        if (cached instanceof JSONObject && ((JSONObject) cached).optJSONObject("preview") != null) apply(((JSONObject) cached).optJSONObject("preview"), true);
        run(() -> api.cachedGet(endpoint), result -> {
            cachedView = result.cachedAt != null;
            JSONObject json = result.json instanceof JSONObject ? ((JSONObject) result.json).optJSONObject("preview") : null;
            if (json != null) apply(json, false);
            if (cachedView) status.setText("オフライン表示（" + Ui.relative(result.cachedAt) + "に保存）・編集できません");
        }, message -> status.setText(message));
    }

    private final Runnable highlight = this::highlight;

    private void apply(JSONObject json, boolean fromCache) {
        if (!"text".equals(json.optString("kind"))) {
            status.setText("このファイルはプレビューできません。");
            return;
        }
        String content = json.optString("content", "");
        language = json.optString("language", "text");
        if (!fromCache && !editor.getText().toString().equals(saved) && !saved.isEmpty()) return;
        saved = content;
        highlighting = true;
        editor.setText(content);
        highlighting = false;
        highlight();
        if (!fromCache && !cachedView) loaded = true;
        setEditable(writable && loaded);
        updateDirty();
    }

    private void setEditable(boolean editable) {
        editor.setFocusable(editable);
        editor.setFocusableInTouchMode(editable);
        editor.setCursorVisible(editable);
        editor.setTextIsSelectable(true);
        if (editable) editor.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        else if (status.getText().length() == 0) status.setText(writable ? "読み込み中…" : "読み取り専用（編集できるのはMarkdownだけです）");
    }

    private void updateDirty() {
        if (save == null) return;
        boolean dirty = loaded && !editor.getText().toString().equals(saved);
        save.setEnabled(dirty);
        save.setAlpha(dirty ? 1f : 0.4f);
        if (writable && loaded) status.setText(dirty ? "未保存の変更があります" : "Markdownは編集して保存できます");
    }

    private void highlight() {
        Editable text = editor.getText();
        if (text.length() > 200_000) return;
        highlighting = true;
        for (ForegroundColorSpan span : text.getSpans(0, text.length(), ForegroundColorSpan.class)) text.removeSpan(span);
        String value = text.toString();
        if (writable) color(text, HEADINGS.matcher(value), Ui.accent);
        else {
            color(text, KEYWORDS.matcher(value), Ui.accent);
            color(text, STRINGS.matcher(value), Ui.ok);
            if (!"markdown".equals(language)) color(text, COMMENTS.matcher(value), Ui.muted);
        }
        highlighting = false;
    }

    private static void color(Editable text, Matcher m, int color) {
        while (m.find()) text.setSpan(new ForegroundColorSpan(color), m.start(), m.end(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    private void togglePreview() {
        showingPreview = !showingPreview;
        if (showingPreview) preview.setText(Markdown.render(editor.getText().toString()));
        previewScroll.setVisibility(showingPreview ? View.VISIBLE : View.GONE);
        editorScroll.setVisibility(showingPreview ? View.GONE : View.VISIBLE);
        toggle.setText(showingPreview ? "編集" : "プレビュー");
    }

    private void save() {
        if (!loaded) return;
        String submitted = editor.getText().toString();
        save.setEnabled(false);
        run(() -> api.put("/api/projects/" + Net.pathSegment(project) + "/file", new JSONObject().put("path", path).put("content", submitted)), ok -> {
            saved = submitted;
            Object cached = api.cached(endpoint);
            if (cached instanceof JSONObject && ((JSONObject) cached).optJSONObject("preview") != null) {
                try {
                    JSONObject p = ((JSONObject) cached).getJSONObject("preview");
                    p.put("content", submitted);
                    api.updateCache(endpoint, cached);
                } catch (Exception ignored) { }
            }
            Feedback.success(this);
            status.setText("保存しました");
            updateDirty();
        }, message -> { status.setText(message); updateDirty(); });
    }
}
