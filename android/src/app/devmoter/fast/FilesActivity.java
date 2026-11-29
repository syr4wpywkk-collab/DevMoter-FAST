package app.devmoter.fast;

import android.os.Bundle;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.view.View;
import org.json.JSONArray;
import org.json.JSONObject;

/** One directory of a PC project; text files open in the native editor. */
public final class FilesActivity extends Screen {
    private String project, path, endpoint;
    private LinearLayout list;
    private TextView error;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (profile == null) return;
        project = getIntent().getStringExtra("project");
        path = getIntent().getStringExtra("path");
        if (project == null) { finish(); return; }
        if (path == null) path = "";
        endpoint = "/api/projects/" + Net.pathSegment(project) + "/files?path=" + Net.query(path);
        scaffold(path.isEmpty() ? getIntent().getStringExtra("title") : path.substring(path.lastIndexOf('/') + 1), true);
        action("更新", v -> load());
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = Ui.column(this);
        error = Ui.text(this, "", 13, Ui.danger);
        error.setPadding(Ui.dp(this, 16), Ui.dp(this, 8), Ui.dp(this, 16), 0);
        error.setVisibility(View.GONE);
        body.addView(error);
        list = Ui.column(this);
        body.addView(list);
        scroll.addView(body);
        root.addView(scroll, Ui.fill(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        Ui.window(this, root);
        Object cached = api.cached(endpoint);
        if (cached != null) render(cached);
        load();
    }

    private void load() {
        run(() -> api.cachedGet(endpoint).json, json -> { error.setVisibility(View.GONE); render(json); },
            message -> { error.setText(message); error.setVisibility(View.VISIBLE); });
    }

    private void render(Object json) {
        list.removeAllViews();
        JSONObject browser = json instanceof JSONObject ? ((JSONObject) json).optJSONObject("browser") : null;
        JSONArray entries = Net.list(browser, "entries");
        if (entries.length() == 0) {
            TextView empty = Ui.text(this, "ファイルがありません", 15, Ui.muted);
            empty.setPadding(Ui.dp(this, 24), Ui.dp(this, 48), Ui.dp(this, 24), 0);
            list.addView(empty);
        }
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.optJSONObject(i);
            if (entry == null) continue;
            String name = entry.optString("name");
            String entryPath = entry.optString("path", name);
            String kind = entry.optString("kind");
            boolean directory = "directory".equals(kind);
            boolean text = entry.optBoolean("previewable") && "text".equals(kind);
            TextView row = Ui.text(this, directory ? name + "/" : name, 15, directory || text ? Ui.ink : Ui.muted);
            row.setTypeface(Ui.mono());
            row.setPadding(Ui.dp(this, 16), Ui.dp(this, 12), Ui.dp(this, 16), Ui.dp(this, 12));
            row.setMinHeight(Ui.dp(this, 48));
            if (directory || text) {
                Ui.rowBackground(row);
                row.setOnClickListener(v -> {
                    Feedback.tap(v);
                    if (directory) startActivity(open(FilesActivity.class).putExtra("project", project).putExtra("path", entryPath)
                        .putExtra("title", getIntent().getStringExtra("title")));
                    else startActivity(open(CodeActivity.class).putExtra("project", project).putExtra("path", entryPath));
                });
            }
            if (i > 0) list.addView(Ui.divider(this));
            list.addView(row);
        }
    }
}
