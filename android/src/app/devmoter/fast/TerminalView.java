package app.devmoter.fast;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.text.InputType;
import android.view.GestureDetector;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;

/** Hardware-accelerated canvas grid for {@link VtScreen}: scrollback drag, pinch to zoom, tap for keyboard, IME input. */
final class TerminalView extends View {
    interface Host {
        void input(String data);
        void resized(int cols, int rows);
    }

    final VtScreen screen = new VtScreen(80, 24);
    private final Host host;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
    private final Paint fill = new Paint();
    private float cellWidth, cellHeight, baseline, textSize;
    private int scrollOffset; // lines above the live screen
    private final GestureDetector gestures;
    private final ScaleGestureDetector scale;
    private float dragRemainder;
    private final char[] one = new char[1];

    TerminalView(Context context, Host host) {
        super(context);
        this.host = host;
        setFocusable(true);
        setFocusableInTouchMode(true);
        setBackgroundColor(Ui.terminalBg);
        paint.setTypeface(Typeface.MONOSPACE);
        setTextSize(Ui.dp(context, 13));
        setContentDescription("ターミナル");
        gestures = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onSingleTapUp(MotionEvent e) { showKeyboard(); return true; }
            @Override public boolean onScroll(MotionEvent a, MotionEvent b, float dx, float dy) {
                if (screen.alternate) return false;
                dragRemainder += dy;
                int lines = (int) (dragRemainder / cellHeight);
                if (lines != 0) {
                    dragRemainder -= lines * cellHeight;
                    scrollOffset = Math.max(0, Math.min(screen.scrollback.size(), scrollOffset - lines));
                    invalidate();
                }
                return true;
            }
        });
        scale = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override public boolean onScale(ScaleGestureDetector d) {
                setTextSize(Math.max(Ui.dp(getContext(), 8), Math.min(Ui.dp(getContext(), 24), textSize * d.getScaleFactor())));
                recompute(getWidth(), getHeight());
                return true;
            }
        });
    }

    private void setTextSize(float size) {
        textSize = size;
        paint.setTextSize(size);
        Paint.FontMetrics m = paint.getFontMetrics();
        cellWidth = paint.measureText("M");
        cellHeight = (float) Math.ceil(m.descent - m.ascent);
        baseline = -m.ascent;
    }

    void showKeyboard() {
        requestFocus();
        InputMethodManager imm = getContext().getSystemService(InputMethodManager.class);
        if (imm != null) imm.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT);
    }

    void followBottom() { scrollOffset = 0; }

    @Override protected void onSizeChanged(int w, int h, int ow, int oh) { recompute(w, h); }

    private void recompute(int w, int h) {
        if (w <= 0 || h <= 0) return;
        int cols = Math.max(20, Math.min(400, (int) ((w - getPaddingLeft() - getPaddingRight()) / cellWidth)));
        int rows = Math.max(5, Math.min(200, (int) ((h - getPaddingTop() - getPaddingBottom()) / cellHeight)));
        screen.resize(cols, rows);
        host.resized(cols, rows);
        invalidate();
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        scale.onTouchEvent(event);
        if (!scale.isInProgress()) gestures.onTouchEvent(event);
        return true;
    }

    @Override protected void onDraw(Canvas canvas) {
        int rows = screen.rows;
        int history = screen.alternate ? 0 : Math.min(scrollOffset, screen.scrollback.size());
        float x0 = getPaddingLeft(), y0 = getPaddingTop();
        for (int r = 0; r < rows; r++) {
            int index = r - history;
            VtScreen.Line line = index < 0 ? screen.scrollback.get(screen.scrollback.size() + index) : screen.line(index);
            float y = y0 + r * cellHeight;
            int n = Math.min(line.ch.length, screen.cols);
            for (int c = 0; c < n; c++) {
                char ch = line.ch[c];
                if (ch == 0) continue;
                int a = line.attr[c];
                int fg = VtScreen.color(line.fg[c], Ui.terminalFg), bg = VtScreen.color(line.bg[c], Ui.terminalBg);
                if ((a & VtScreen.INVERSE) != 0) { int t = fg; fg = bg; bg = t; }
                boolean cursor = index == screen.cursorY && c == screen.cursorX && screen.cursorVisible && history == 0;
                if (cursor) { int t = fg; fg = bg; bg = Ui.terminalFg; fg = Ui.terminalBg; }
                boolean wide = c + 1 < n && line.ch[c + 1] == 0;
                float x = x0 + c * cellWidth;
                if (bg != Ui.terminalBg) { fill.setColor(bg); canvas.drawRect(x, y, x + cellWidth * (wide ? 2 : 1), y + cellHeight, fill); }
                if (ch == ' ') continue;
                paint.setColor((a & VtScreen.DIM) != 0 ? (fg & 0x00FFFFFF) | 0x99000000 : fg);
                paint.setFakeBoldText((a & VtScreen.BOLD) != 0);
                paint.setUnderlineText((a & VtScreen.UNDERLINE) != 0);
                one[0] = ch;
                canvas.drawText(one, 0, 1, x, y + baseline, paint);
            }
        }
    }

    // MARK: Keyboard input

    @Override public boolean onCheckIsTextEditor() { return true; }

    @Override public InputConnection onCreateInputConnection(EditorInfo info) {
        info.inputType = InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS;
        info.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_FULLSCREEN | EditorInfo.IME_ACTION_NONE;
        return new BaseInputConnection(this, false) {
            @Override public boolean commitText(CharSequence text, int newCursorPosition) {
                String value = text.toString().replace("\n", "\r");
                if (!value.isEmpty()) host.input(value);
                return true;
            }
            @Override public boolean deleteSurroundingText(int before, int after) {
                for (int i = 0; i < Math.max(1, before); i++) host.input("\u007f");
                return true;
            }
            @Override public boolean sendKeyEvent(KeyEvent event) {
                if (event.getAction() == KeyEvent.ACTION_DOWN) return onKeyDown(event.getKeyCode(), event);
                return true;
            }
        };
    }

    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        String app = screen.appCursorKeys ? "\u001bO" : "\u001b[";
        switch (keyCode) {
            case KeyEvent.KEYCODE_ENTER: case KeyEvent.KEYCODE_NUMPAD_ENTER: host.input("\r"); return true;
            case KeyEvent.KEYCODE_DEL: host.input("\u007f"); return true;
            case KeyEvent.KEYCODE_FORWARD_DEL: host.input("\u001b[3~"); return true;
            case KeyEvent.KEYCODE_TAB: host.input("\t"); return true;
            case KeyEvent.KEYCODE_ESCAPE: host.input("\u001b"); return true;
            case KeyEvent.KEYCODE_DPAD_UP: host.input(app + "A"); return true;
            case KeyEvent.KEYCODE_DPAD_DOWN: host.input(app + "B"); return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT: host.input(app + "C"); return true;
            case KeyEvent.KEYCODE_DPAD_LEFT: host.input(app + "D"); return true;
            case KeyEvent.KEYCODE_MOVE_HOME: host.input("\u001b[H"); return true;
            case KeyEvent.KEYCODE_MOVE_END: host.input("\u001b[F"); return true;
            case KeyEvent.KEYCODE_PAGE_UP: host.input("\u001b[5~"); return true;
            case KeyEvent.KEYCODE_PAGE_DOWN: host.input("\u001b[6~"); return true;
            default: break;
        }
        if (event.isCtrlPressed() && keyCode >= KeyEvent.KEYCODE_A && keyCode <= KeyEvent.KEYCODE_Z) {
            host.input(String.valueOf((char) (keyCode - KeyEvent.KEYCODE_A + 1)));
            return true;
        }
        int unicode = event.getUnicodeChar(event.getMetaState() & ~KeyEvent.META_CTRL_MASK);
        if (unicode > 0) { host.input(new String(Character.toChars(unicode))); return true; }
        return super.onKeyDown(keyCode, event);
    }
}
