package com.mclarkelauer.hadescompanion;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;

/**
 * Reads the latest run state from either source the mod can produce:
 *  - state.json: the whole file is the state (32-bit game, which can write files)
 *  - console.log: the game's console output, captured by launch-hades.bat
 *    (64-bit game, which can't write files but can print). The state is the
 *    last complete line containing "HadesLive: State: ".
 * Plain Java, no Android types, so it can be tested off-device.
 */
public final class StateSource {
    static final String MARKER = "HadesLive: State: ";
    /** How much of the end of a log to read: plenty for several state lines. */
    static final int TAIL_BYTES = 256 * 1024;

    private StateSource() {}

    static boolean isLog(File f) {
        return f.getName().toLowerCase().endsWith(".log");
    }

    /** The state JSON from {@code f}, or "" if there isn't a complete one yet. */
    public static String read(File f) throws IOException {
        return isLog(f) ? lastStateLine(f) : readAll(f);
    }

    static String readAll(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    static String lastStateLine(File f) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            long len = raf.length();
            long start = Math.max(0, len - TAIL_BYTES);
            byte[] buf = new byte[(int) (len - start)];
            raf.seek(start);
            raf.readFully(buf);
            return lastStateLine(new String(buf, StandardCharsets.UTF_8));
        }
    }

    /** Last complete (newline-terminated) line carrying the marker. */
    static String lastStateLine(String text) {
        int end = text.lastIndexOf('\n');
        while (end > 0) {
            int lineStart = text.lastIndexOf('\n', end - 1) + 1;
            String line = text.substring(lineStart, end).trim();
            int at = line.indexOf(MARKER);
            if (at >= 0) {
                String json = line.substring(at + MARKER.length()).trim();
                if (json.startsWith("{") && json.endsWith("}")) return json;
            }
            end = lineStart - 1;
        }
        return "";
    }
}
