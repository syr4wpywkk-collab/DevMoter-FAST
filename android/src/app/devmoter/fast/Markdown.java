package app.devmoter.fast;

import android.graphics.Typeface;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.BackgroundColorSpan;
import android.text.style.ForegroundColorSpan;
import android.text.style.LeadingMarginSpan;
import android.text.style.QuoteSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;
import android.text.style.TypefaceSpan;
import android.text.style.URLSpan;
import android.util.LruCache;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Lightweight Markdown → spans: headings, lists, quotes, rules, fenced code, tables and inline styles. Results are cached. */
final class Markdown {
    private Markdown() { }

    private static final LruCache<String, CharSequence> CACHE = new LruCache<>(200);
    private static final Pattern HEADING = Pattern.compile("^(#{1,6})\\s+(.*)$");
    private static final Pattern BULLET = Pattern.compile("^(\\s*)[-*+]\\s+(.*)$");
    private static final Pattern NUMBERED = Pattern.compile("^(\\s*)(\\d+[.)])\\s+(.*)$");
    private static final Pattern RULE = Pattern.compile("^\\s*([-*_])(\\s*\\1){2,}\\s*$");
    private static final Pattern TABLE_SEPARATOR = Pattern.compile("^\\s*\\|?\\s*:?-{2,}:?\\s*(\\|\\s*:?-{2,}:?\\s*)*\\|?\\s*$");
    private static final Pattern INLINE = Pattern.compile("`([^`]+)`|\\*\\*([^*]+)\\*\\*|__([^_]+)__|\\*([^*\\s][^*]*)\\*|\\[([^\\]]+)\\]\\((https://[^)\\s]+)\\)");

    static CharSequence render(String text) {
        CharSequence hit = CACHE.get(text);
        if (hit != null) return hit;
        SpannableStringBuilder out = new SpannableStringBuilder();
        String[] lines = text.replace("\r\n", "\n").split("\n", -1);
        int codeBg = (Ui.ink & 0x00FFFFFF) | 0x14000000;
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (line.trim().startsWith("```")) {
                StringBuilder code = new StringBuilder();
                i++;
                while (i < lines.length && !lines[i].trim().startsWith("```")) {
                    if (code.length() > 0) code.append('\n');
                    code.append(lines[i]);
                    i++;
                }
                newBlock(out);
                int start = out.length();
                out.append(code);
                out.setSpan(new TypefaceSpan("monospace"), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new RelativeSizeSpan(0.9f), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new BackgroundColorSpan(codeBg), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.append('\n');
                continue;
            }
            if (line.contains("|") && i + 1 < lines.length && TABLE_SEPARATOR.matcher(lines[i + 1]).matches()) {
                newBlock(out);
                int start = out.length();
                out.append(tableRow(line));
                i++;
                while (i + 1 < lines.length && lines[i + 1].contains("|") && !lines[i + 1].trim().isEmpty()) {
                    i++;
                    out.append('\n').append(tableRow(lines[i]));
                }
                out.setSpan(new TypefaceSpan("monospace"), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new RelativeSizeSpan(0.9f), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.append('\n');
                continue;
            }
            Matcher m;
            if ((m = HEADING.matcher(line)).matches()) {
                newBlock(out);
                int start = out.length();
                inline(out, m.group(2));
                float size = new float[]{1.35f, 1.2f, 1.1f, 1.05f, 1f, 1f}[m.group(1).length() - 1];
                out.setSpan(new RelativeSizeSpan(size), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new StyleSpan(Typeface.BOLD), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.append('\n');
            } else if (RULE.matcher(line).matches()) {
                int start = out.length();
                out.append("──────────\n");
                out.setSpan(new ForegroundColorSpan(Ui.line), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if ((m = BULLET.matcher(line)).matches()) {
                listItem(out, m.group(1).length() / 2, "•", m.group(2));
            } else if ((m = NUMBERED.matcher(line)).matches()) {
                listItem(out, m.group(1).length() / 2, m.group(2), m.group(3));
            } else if (line.startsWith(">")) {
                int start = out.length();
                inline(out, line.replaceFirst("^>\\s?", ""));
                out.append('\n');
                out.setSpan(new QuoteSpan(Ui.line), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new ForegroundColorSpan(Ui.muted), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (line.trim().isEmpty()) {
                if (out.length() > 0 && !endsWithBlank(out)) out.append('\n');
            } else {
                inline(out, line);
                out.append('\n');
            }
        }
        while (out.length() > 0 && out.charAt(out.length() - 1) == '\n') out.delete(out.length() - 1, out.length());
        CACHE.put(text, out);
        return out;
    }

    private static boolean endsWithBlank(SpannableStringBuilder out) {
        return out.length() >= 2 && out.charAt(out.length() - 1) == '\n' && out.charAt(out.length() - 2) == '\n';
    }

    private static void newBlock(SpannableStringBuilder out) {
        if (out.length() > 0 && out.charAt(out.length() - 1) != '\n') out.append('\n');
    }

    private static void listItem(SpannableStringBuilder out, int depth, String marker, String body) {
        int start = out.length();
        out.append(marker).append(' ');
        inline(out, body);
        out.append('\n');
        int indent = 24 * (depth + 1);
        out.setSpan(new LeadingMarginSpan.Standard(indent - 18, indent), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }

    private static String tableRow(String line) {
        String trimmed = line.trim();
        if (trimmed.startsWith("|")) trimmed = trimmed.substring(1);
        if (trimmed.endsWith("|")) trimmed = trimmed.substring(0, trimmed.length() - 1);
        StringBuilder row = new StringBuilder();
        for (String cell : trimmed.split("\\|")) {
            if (row.length() > 0) row.append(" │ ");
            row.append(cell.trim());
        }
        return row.toString();
    }

    static void inline(SpannableStringBuilder out, String text) {
        Matcher m = INLINE.matcher(text);
        int last = 0;
        int codeBg = (Ui.ink & 0x00FFFFFF) | 0x14000000;
        while (m.find()) {
            out.append(text, last, m.start());
            int start = out.length();
            if (m.group(1) != null) {
                out.append(m.group(1));
                out.setSpan(new TypefaceSpan("monospace"), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new BackgroundColorSpan(codeBg), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (m.group(2) != null || m.group(3) != null) {
                out.append(m.group(2) != null ? m.group(2) : m.group(3));
                out.setSpan(new StyleSpan(Typeface.BOLD), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else if (m.group(4) != null) {
                out.append(m.group(4));
                out.setSpan(new StyleSpan(Typeface.ITALIC), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            } else {
                out.append(m.group(5));
                out.setSpan(new URLSpan(m.group(6)), start, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            }
            last = m.end();
        }
        out.append(text, last, text.length());
    }
}
