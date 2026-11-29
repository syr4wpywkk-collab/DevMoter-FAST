package app.devmoter.fast;

import android.util.Base64;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.List;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** Minimal RFC 6455 client over TLS (wss only, system trust + hostname verification). Blocking; run on a worker thread. */
final class WebSocket {
    interface Listener {
        void onText(String text);
    }

    static final class Closed extends IOException {
        final int code;
        Closed(int code) { super("closed " + code); this.code = code; }
    }

    private static final SecureRandom RANDOM = new SecureRandom();
    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
    private volatile boolean closed;

    private WebSocket(Socket socket) throws IOException {
        this.socket = socket;
        in = new BufferedInputStream(socket.getInputStream());
        out = socket.getOutputStream();
    }

    static WebSocket connect(URL url, List<String> protocols, String origin, String cookie) throws IOException {
        if (!"https".equals(url.getProtocol())) throw new IOException("wss only");
        int port = url.getPort() == -1 ? 443 : url.getPort();
        Socket plain = new Socket();
        SSLSocket socket = null;
        try {
            plain.connect(new InetSocketAddress(url.getHost(), port), 15_000);
            socket = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(plain, url.getHost(), port, true);
            socket.startHandshake();
            if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(url.getHost(), socket.getSession())) throw new IOException("hostname mismatch");
            socket.setSoTimeout(0);
            WebSocket ws = new WebSocket(socket);
            ws.handshake(url, port, protocols, origin, cookie);
            return ws;
        } catch (IOException e) {
            try { if (socket != null) socket.close(); else plain.close(); } catch (IOException ignored) { }
            throw e;
        }
    }

    private void handshake(URL url, int port, List<String> protocols, String origin, String cookie) throws IOException {
        byte[] nonce = new byte[16];
        RANDOM.nextBytes(nonce);
        String key = Base64.encodeToString(nonce, Base64.NO_WRAP);
        StringBuilder request = new StringBuilder();
        String path = url.getFile().isEmpty() ? "/" : url.getFile();
        request.append("GET ").append(path).append(" HTTP/1.1\r\n")
            .append("Host: ").append(url.getHost()).append(port == 443 ? "" : ":" + port).append("\r\n")
            .append("Upgrade: websocket\r\nConnection: Upgrade\r\n")
            .append("Sec-WebSocket-Key: ").append(key).append("\r\n")
            .append("Sec-WebSocket-Version: 13\r\n")
            .append("Sec-WebSocket-Protocol: ").append(String.join(", ", protocols)).append("\r\n")
            .append("Origin: ").append(origin).append("\r\n");
        if (cookie != null && !cookie.isEmpty()) request.append("Cookie: ").append(cookie).append("\r\n");
        request.append("\r\n");
        out.write(request.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
        String status = readLine();
        if (status == null || !status.startsWith("HTTP/1.1 101")) {
            int code = 0;
            try { code = Integer.parseInt(status.split(" ")[1]); } catch (Exception ignored) { }
            throw new Closed(code == 401 || code == 403 ? 1008 : 1006);
        }
        String accept = null;
        String line;
        while ((line = readLine()) != null && !line.isEmpty()) {
            int colon = line.indexOf(':');
            if (colon > 0 && line.substring(0, colon).trim().toLowerCase(Locale.ROOT).equals("sec-websocket-accept")) accept = line.substring(colon + 1).trim();
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII));
            if (!Base64.encodeToString(digest, Base64.NO_WRAP).equals(accept)) throw new IOException("bad accept");
        } catch (java.security.NoSuchAlgorithmException e) { throw new IOException(e); }
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') line.write(b);
            if (line.size() > 8192) throw new IOException("header too long");
        }
        if (b == -1 && line.size() == 0) return null;
        return new String(line.toByteArray(), StandardCharsets.UTF_8);
    }

    /** Reads frames until the socket closes; throws {@link Closed} with the close code. */
    void listen(Listener listener) throws IOException {
        DataInputStream data = new DataInputStream(in);
        ByteArrayOutputStream message = new ByteArrayOutputStream();
        while (!closed) {
            int b0 = data.read();
            if (b0 == -1) throw new Closed(1006);
            int b1 = data.readUnsignedByte();
            boolean fin = (b0 & 0x80) != 0;
            int opcode = b0 & 0x0F;
            long length = b1 & 0x7F;
            if (length == 126) length = data.readUnsignedShort();
            else if (length == 127) length = data.readLong();
            if (length < 0 || length > 16 * 1024 * 1024) throw new IOException("frame too large");
            byte[] mask = null;
            if ((b1 & 0x80) != 0) { mask = new byte[4]; data.readFully(mask); }
            byte[] payload = new byte[(int) length];
            data.readFully(payload);
            if (mask != null) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
            switch (opcode) {
                case 0x0: case 0x1: case 0x2:
                    message.write(payload);
                    if (fin) {
                        if (opcode != 0x2) listener.onText(new String(message.toByteArray(), StandardCharsets.UTF_8));
                        message.reset();
                    }
                    break;
                case 0x8:
                    int code = payload.length >= 2 ? ((payload[0] & 0xFF) << 8) | (payload[1] & 0xFF) : 1005;
                    try { frame(0x8, payload); } catch (IOException ignored) { }
                    close();
                    throw new Closed(code);
                case 0x9: frame(0xA, payload); break;
                default: break;
            }
        }
        throw new Closed(1000);
    }

    void send(String text) throws IOException { frame(0x1, text.getBytes(StandardCharsets.UTF_8)); }

    private synchronized void frame(int opcode, byte[] payload) throws IOException {
        if (closed) throw new IOException("closed");
        ByteArrayOutputStream frame = new ByteArrayOutputStream(payload.length + 14);
        frame.write(0x80 | opcode);
        if (payload.length < 126) frame.write(0x80 | payload.length);
        else if (payload.length < 65536) { frame.write(0x80 | 126); frame.write(payload.length >> 8); frame.write(payload.length & 0xFF); }
        else { frame.write(0x80 | 127); for (int i = 7; i >= 0; i--) frame.write((int) (((long) payload.length >> (8 * i)) & 0xFF)); }
        byte[] mask = new byte[4];
        RANDOM.nextBytes(mask);
        frame.write(mask);
        for (int i = 0; i < payload.length; i++) frame.write(payload[i] ^ mask[i & 3]);
        out.write(frame.toByteArray());
        out.flush();
    }

    void close() {
        closed = true;
        // Closing TLS writes close_notify, which Android forbids on the main thread.
        Net.IO.execute(() -> { try { socket.close(); } catch (IOException ignored) { } });
    }
}
