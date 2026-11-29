package app.devmoter.fast;

import java.util.ArrayList;
import java.util.List;

/**
 * Small VT100/xterm screen model: cursor addressing, erase, scroll regions, insert/delete, SGR colors and the
 * alternate screen used by vim/top/less. The parser keeps its state between chunks, so escape sequences split
 * across WebSocket messages are handled (Android counterpart of the iOS split alt-screen fix).
 */
final class VtScreen {
    static final int BOLD = 1, UNDERLINE = 2, INVERSE = 4, DIM = 8;
    static final int DEFAULT = -1;
    private static final int SCROLLBACK = 5000;

    static final class Line {
        int[] ch; int[] fg; int[] bg; byte[] attr;
        Line(int cols) { ch = new int[cols]; fg = new int[cols]; bg = new int[cols]; attr = new byte[cols]; clear(0, cols, DEFAULT, DEFAULT); }
        void clear(int from, int to, int fgColor, int bgColor) {
            for (int i = Math.max(0, from); i < Math.min(to, ch.length); i++) { ch[i] = ' '; fg[i] = fgColor; bg[i] = bgColor; attr[i] = 0; }
        }
        Line resized(int cols) {
            Line line = new Line(cols);
            int n = Math.min(cols, ch.length);
            System.arraycopy(ch, 0, line.ch, 0, n); System.arraycopy(fg, 0, line.fg, 0, n);
            System.arraycopy(bg, 0, line.bg, 0, n); System.arraycopy(attr, 0, line.attr, 0, n);
            return line;
        }
        String text() {
            StringBuilder s = new StringBuilder();
            for (int c : ch) if (c != 0) s.appendCodePoint(c);
            int end = s.length();
            while (end > 0 && s.charAt(end - 1) == ' ') end--;
            return s.substring(0, end);
        }
    }

    int cols, rows;
    final List<Line> scrollback = new ArrayList<>();
    private Line[] main, alt, screen;
    int cursorX, cursorY;
    boolean cursorVisible = true, appCursorKeys, alternate;
    private int savedX, savedY, top, bottom;
    private int fg = DEFAULT, bg = DEFAULT, attr;
    private boolean wrapPending, autoWrap = true;
    private int state; // 0 ground, 1 ESC, 2 CSI, 3 OSC, 4 charset, 5 OSC-ESC
    private final StringBuilder params = new StringBuilder();
    int revision;

    VtScreen(int cols, int rows) {
        this.cols = cols; this.rows = rows;
        main = blank(rows, cols); alt = blank(rows, cols); screen = main;
        top = 0; bottom = rows - 1;
    }

    private static Line[] blank(int rows, int cols) {
        Line[] lines = new Line[rows];
        for (int i = 0; i < rows; i++) lines[i] = new Line(cols);
        return lines;
    }

    Line line(int row) { return screen[row]; }

    void resize(int newCols, int newRows) {
        if (newCols == cols && newRows == rows) return;
        main = resizeLines(main, newCols, newRows, true);
        alt = resizeLines(alt, newCols, newRows, false);
        screen = alternate ? alt : main;
        if (!alternate && cursorY >= newRows) cursorY = newRows - 1;
        cols = newCols; rows = newRows;
        cursorX = Math.min(cursorX, cols - 1); cursorY = Math.min(cursorY, rows - 1);
        savedX = Math.min(savedX, cols - 1); savedY = Math.min(savedY, rows - 1);
        top = 0; bottom = rows - 1;
        wrapPending = false;
        revision++;
    }

    private Line[] resizeLines(Line[] lines, int newCols, int newRows, boolean keep) {
        List<Line> list = new ArrayList<>();
        for (Line l : lines) list.add(l.resized(newCols));
        while (list.size() > newRows) {
            int last = list.size() - 1;
            if (keep && (cursorY < last && list.get(last).text().isEmpty())) { list.remove(last); continue; }
            Line first = list.remove(0);
            if (keep) { pushScrollback(first); if (screen == main) cursorY = Math.max(0, cursorY - 1); }
        }
        while (list.size() < newRows) list.add(new Line(newCols));
        return list.toArray(new Line[0]);
    }

    private void pushScrollback(Line line) {
        scrollback.add(line);
        if (scrollback.size() > SCROLLBACK) scrollback.subList(0, scrollback.size() - SCROLLBACK).clear();
    }

    void feed(String data) {
        for (int i = 0; i < data.length(); i++) {
            char c = data.charAt(i);
            int cp = c;
            if (Character.isHighSurrogate(c) && i + 1 < data.length() && Character.isLowSurrogate(data.charAt(i + 1))) {
                cp = Character.toCodePoint(c, data.charAt(++i));
            }
            step(cp);
        }
        revision++;
    }

    private void step(int c) {
        switch (state) {
            case 1: escape(c); return;
            case 2:
                if (c >= 0x40 && c <= 0x7E) { csi((char) c); state = 0; }
                else if (params.length() < 64) params.append((char) c);
                return;
            case 3:
                if (c == 0x07) state = 0; else if (c == 0x1B) state = 5;
                return;
            case 5: state = c == '\\' ? 0 : 3; return;
            case 4: state = 0; return;
            default: break;
        }
        switch (c) {
            case 0x1B: state = 1; return;
            case '\r': cursorX = 0; wrapPending = false; return;
            case '\n': case 0x0B: case 0x0C: lineFeed(); return;
            case 0x08: if (cursorX > 0) cursorX--; wrapPending = false; return;
            case '\t': cursorX = Math.min(cols - 1, (cursorX / 8 + 1) * 8); return;
            case 0x07: case 0x00: case 0x0E: case 0x0F: return;
            default: if (c >= 0x20) print(c);
        }
    }

    private void escape(int c) {
        state = 0;
        switch (c) {
            case '[': params.setLength(0); state = 2; break;
            case ']': state = 3; break;
            case '(': case ')': case '*': case '+': state = 4; break;
            case '7': savedX = cursorX; savedY = cursorY; break;
            case '8': restoreCursor(); break;
            case 'D': lineFeed(); break;
            case 'E': cursorX = 0; lineFeed(); break;
            case 'M': if (cursorY == top) scrollDown(1); else if (cursorY > 0) cursorY--; break;
            case 'c': reset(); break;
            default: break;
        }
    }

    private void restoreCursor() {
        cursorX = clamp(savedX, cols); cursorY = clamp(savedY, rows); wrapPending = false;
    }

    private void reset() {
        main = blank(rows, cols); alt = blank(rows, cols); screen = main; alternate = false;
        cursorX = cursorY = 0; fg = bg = DEFAULT; attr = 0; top = 0; bottom = rows - 1;
        cursorVisible = true; appCursorKeys = false;
    }

    static boolean wide(int cp) {
        return (cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF && cp != 0x303F) || (cp >= 0xAC00 && cp <= 0xD7A3) ||
            (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFF60) ||
            (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x1F300 && cp <= 0x1F64F) || (cp >= 0x1F900 && cp <= 0x1F9FF) ||
            (cp >= 0x20000 && cp <= 0x3FFFD);
    }

    private void print(int cp) {
        int width = wide(cp) ? 2 : 1;
        if (wrapPending || cursorX + width > cols) {
            if (autoWrap) { cursorX = 0; lineFeed(); } else cursorX = cols - width;
            wrapPending = false;
        }
        Line line = screen[cursorY];
        put(line, cursorX, cp);
        if (width == 2 && cursorX + 1 < cols) put(line, cursorX + 1, 0);
        cursorX += width;
        if (cursorX >= cols) { cursorX = cols - 1; wrapPending = true; }
    }

    private void put(Line line, int x, int ch) {
        line.ch[x] = ch; line.fg[x] = fg; line.bg[x] = bg; line.attr[x] = (byte) attr;
    }

    private void lineFeed() {
        wrapPending = false;
        if (cursorY == bottom) scrollUp(1);
        else if (cursorY < rows - 1) cursorY++;
    }

    private void scrollUp(int n) {
        for (int k = 0; k < n; k++) {
            Line first = screen[top];
            if (screen == main && top == 0) pushScrollback(first);
            System.arraycopy(screen, top + 1, screen, top, bottom - top);
            screen[bottom] = new Line(cols);
            screen[bottom].clear(0, cols, DEFAULT, bg);
        }
    }

    private void scrollDown(int n) {
        for (int k = 0; k < n; k++) {
            System.arraycopy(screen, top, screen, top + 1, bottom - top);
            screen[top] = new Line(cols);
            screen[top].clear(0, cols, DEFAULT, bg);
        }
    }

    private int[] numbers(int defaults) {
        String raw = params.toString().replace("?", "").replace(">", "").replace("=", "");
        if (raw.isEmpty()) return new int[]{defaults};
        String[] parts = raw.split("[;:]", -1);
        int[] out = new int[parts.length];
        for (int i = 0; i < parts.length; i++) {
            try { out[i] = parts[i].isEmpty() ? defaults : Integer.parseInt(parts[i]); } catch (NumberFormatException e) { out[i] = defaults; }
        }
        return out;
    }

    private void csi(char command) {
        boolean priv = params.length() > 0 && params.charAt(0) == '?';
        int[] p = numbers(command == 'm' || command == 'J' || command == 'K' ? 0 : 1);
        int n = Math.max(1, p[0]);
        wrapPending = false;
        switch (command) {
            case 'A': cursorY = Math.max(cursorY < top ? 0 : top, cursorY - n); break;
            case 'B': cursorY = Math.min(cursorY > bottom ? rows - 1 : bottom, cursorY + n); break;
            case 'C': cursorX = Math.min(cols - 1, cursorX + n); break;
            case 'D': cursorX = Math.max(0, cursorX - n); break;
            case 'E': cursorX = 0; cursorY = Math.min(rows - 1, cursorY + n); break;
            case 'F': cursorX = 0; cursorY = Math.max(0, cursorY - n); break;
            case 'G': case '`': cursorX = clamp(n - 1, cols); break;
            case 'd': cursorY = clamp(n - 1, rows); break;
            case 'H': case 'f':
                cursorY = clamp(Math.max(1, p[0]) - 1, rows);
                cursorX = clamp((p.length > 1 ? Math.max(1, p[1]) : 1) - 1, cols);
                break;
            case 'J': erase(p[0]); break;
            case 'K': {
                Line line = screen[cursorY];
                if (p[0] == 0) line.clear(cursorX, cols, DEFAULT, bg);
                else if (p[0] == 1) line.clear(0, cursorX + 1, DEFAULT, bg);
                else line.clear(0, cols, DEFAULT, bg);
                break;
            }
            case 'L': if (cursorY >= top && cursorY <= bottom) { int t = top; top = cursorY; scrollDown(Math.min(n, bottom - cursorY + 1)); top = t; } break;
            case 'M': if (cursorY >= top && cursorY <= bottom) { int t = top; top = cursorY; scrollUpNoHistory(Math.min(n, bottom - cursorY + 1)); top = t; } break;
            case 'P': { Line l = screen[cursorY]; int k = Math.min(n, cols - cursorX);
                System.arraycopy(l.ch, cursorX + k, l.ch, cursorX, cols - cursorX - k); System.arraycopy(l.fg, cursorX + k, l.fg, cursorX, cols - cursorX - k);
                System.arraycopy(l.bg, cursorX + k, l.bg, cursorX, cols - cursorX - k); System.arraycopy(l.attr, cursorX + k, l.attr, cursorX, cols - cursorX - k);
                l.clear(cols - k, cols, DEFAULT, bg); break; }
            case '@': { Line l = screen[cursorY]; int k = Math.min(n, cols - cursorX);
                System.arraycopy(l.ch, cursorX, l.ch, cursorX + k, cols - cursorX - k); System.arraycopy(l.fg, cursorX, l.fg, cursorX + k, cols - cursorX - k);
                System.arraycopy(l.bg, cursorX, l.bg, cursorX + k, cols - cursorX - k); System.arraycopy(l.attr, cursorX, l.attr, cursorX + k, cols - cursorX - k);
                l.clear(cursorX, cursorX + k, DEFAULT, bg); break; }
            case 'X': screen[cursorY].clear(cursorX, cursorX + n, DEFAULT, bg); break;
            case 'S': scrollUpNoHistory(n); break;
            case 'T': scrollDown(n); break;
            case 'r':
                top = clamp(Math.max(1, p[0]) - 1, rows);
                bottom = p.length > 1 && p[1] > 0 ? clamp(p[1] - 1, rows) : rows - 1;
                if (bottom <= top) { top = 0; bottom = rows - 1; }
                cursorX = 0; cursorY = 0;
                break;
            case 's': savedX = cursorX; savedY = cursorY; break;
            case 'u': restoreCursor(); break;
            case 'm': sgr(p); break;
            case 'h': case 'l': if (priv) mode(p, command == 'h'); break;
            default: break;
        }
    }

    private void scrollUpNoHistory(int n) {
        for (int k = 0; k < n; k++) {
            System.arraycopy(screen, top + 1, screen, top, bottom - top);
            screen[bottom] = new Line(cols);
            screen[bottom].clear(0, cols, DEFAULT, bg);
        }
    }

    private static int clamp(int v, int size) { return Math.max(0, Math.min(size - 1, v)); }

    private void erase(int mode) {
        if (mode == 0) { screen[cursorY].clear(cursorX, cols, DEFAULT, bg); for (int y = cursorY + 1; y < rows; y++) screen[y].clear(0, cols, DEFAULT, bg); }
        else if (mode == 1) { screen[cursorY].clear(0, cursorX + 1, DEFAULT, bg); for (int y = 0; y < cursorY; y++) screen[y].clear(0, cols, DEFAULT, bg); }
        else {
            if (mode == 2 && screen == main) for (int y = 0; y < rows; y++) if (!screen[y].text().isEmpty()) { pushScrollback(screen[y].resized(cols)); }
            for (int y = 0; y < rows; y++) screen[y].clear(0, cols, DEFAULT, bg);
            if (mode == 3) scrollback.clear();
        }
    }

    private void mode(int[] p, boolean on) {
        for (int m : p) {
            switch (m) {
                case 1: appCursorKeys = on; break;
                case 7: autoWrap = on; break;
                case 25: cursorVisible = on; break;
                case 47: case 1047: case 1049:
                    if (on && !alternate) {
                        if (m == 1049) { savedX = cursorX; savedY = cursorY; }
                        alt = blank(rows, cols); screen = alt; alternate = true;
                    } else if (!on && alternate) {
                        screen = main; alternate = false;
                        if (m == 1049) restoreCursor();
                    }
                    top = 0; bottom = rows - 1;
                    break;
                default: break;
            }
        }
    }

    private void sgr(int[] p) {
        for (int i = 0; i < p.length; i++) {
            int v = p[i];
            if (v == 0) { fg = bg = DEFAULT; attr = 0; }
            else if (v == 1) attr |= BOLD;
            else if (v == 2) attr |= DIM;
            else if (v == 4) attr |= UNDERLINE;
            else if (v == 7) attr |= INVERSE;
            else if (v == 22) attr &= ~(BOLD | DIM);
            else if (v == 24) attr &= ~UNDERLINE;
            else if (v == 27) attr &= ~INVERSE;
            else if (v >= 30 && v <= 37) fg = v - 30;
            else if (v == 39) fg = DEFAULT;
            else if (v >= 40 && v <= 47) bg = v - 40;
            else if (v == 49) bg = DEFAULT;
            else if (v >= 90 && v <= 97) fg = v - 90 + 8;
            else if (v >= 100 && v <= 107) bg = v - 100 + 8;
            else if ((v == 38 || v == 48) && i + 1 < p.length) {
                int color = DEFAULT;
                if (p[i + 1] == 5 && i + 2 < p.length) { color = p[i + 2] & 0xFF; i += 2; }
                else if (p[i + 1] == 2 && i + 4 < p.length) { color = 0x1000000 | ((p[i + 2] & 0xFF) << 16) | ((p[i + 3] & 0xFF) << 8) | (p[i + 4] & 0xFF); i += 4; }
                if (v == 38) fg = color; else bg = color;
            }
        }
    }

    private static final int[] BASE = {0xFF1E2329, 0xFFE5534B, 0xFF57AB5A, 0xFFC69026, 0xFF539BF5, 0xFFB083F0, 0xFF39C5CF, 0xFFD8DEE4,
        0xFF636E7B, 0xFFFF938A, 0xFF6BC46D, 0xFFDAAA3F, 0xFF6CB6FF, 0xFFDCBDFB, 0xFF56D4DD, 0xFFFFFFFF};

    static int color(int value, int fallback) {
        if (value == DEFAULT) return fallback;
        if ((value & 0x1000000) != 0) return 0xFF000000 | (value & 0xFFFFFF);
        if (value < 16) return BASE[value];
        if (value < 232) {
            int v = value - 16, r = v / 36, g = (v / 6) % 6, b = v % 6;
            return 0xFF000000 | (level(r) << 16) | (level(g) << 8) | level(b);
        }
        int gray = 8 + (value - 232) * 10;
        return 0xFF000000 | (gray << 16) | (gray << 8) | gray;
    }

    private static int level(int v) { return v == 0 ? 0 : 55 + v * 40; }

    String text() {
        StringBuilder out = new StringBuilder();
        if (!alternate) for (Line l : scrollback) out.append(l.text()).append('\n');
        for (Line l : screen) out.append(l.text()).append('\n');
        return out.toString().replaceAll("\\n+$", "\n");
    }
}
