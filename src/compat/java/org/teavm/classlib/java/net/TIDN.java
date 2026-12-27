package org.teavm.classlib.java.net;

/** java.net.IDN: server names with letters outside ASCII, written the way the name service wants them. */
public final class TIDN {
    private TIDN() {
    }

    public static String toASCII(String input) {
        StringBuilder out = new StringBuilder();
        int from = 0;
        for (int i = 0; i <= input.length(); i++) {
            if (i < input.length() && !isDot(input.charAt(i))) {
                continue;
            }
            String label = input.substring(from, i);
            // Only the end may be empty ("example.com."), and a lone dot is the root.
            if (label.isEmpty() && i < input.length() && input.length() > 1) {
                throw new IllegalArgumentException("Empty label is not a legal name");
            }
            out.append(label(label));
            if (i < input.length()) {
                out.append('.');
            }
            from = i + 1;
        }
        return out.toString();
    }

    private static boolean isDot(char c) {
        return c == '.' || c == '\u3002' || c == '\uFF0E' || c == '\uFF61';
    }

    private static String label(String label) {
        String out = label;
        for (int i = 0; i < label.length(); i++) {
            if (label.charAt(i) >= 0x80) {
                out = "xn--" + punycode(label.toLowerCase());
                break;
            }
        }
        if (out.length() > 63) {
            throw new IllegalArgumentException("The label in the input is too long");
        }
        return out;
    }

    /** RFC 3492. */
    private static String punycode(String s) {
        StringBuilder out = new StringBuilder();
        int[] points = s.codePoints().toArray();
        for (int p : points) {
            if (p < 0x80) {
                out.append((char) p);
            }
        }
        int basic = out.length();
        int done = basic;
        if (basic > 0) {
            out.append('-');
        }
        int n = 0x80;
        int delta = 0;
        int bias = 72;
        while (done < points.length) {
            int next = Integer.MAX_VALUE;
            for (int p : points) {
                if (p >= n && p < next) {
                    next = p;
                }
            }
            delta += (next - n) * (done + 1);
            n = next;
            for (int p : points) {
                if (p < n) {
                    delta++;
                } else if (p == n) {
                    int q = delta;
                    for (int k = 36;; k += 36) {
                        int t = k <= bias ? 1 : Math.min(k - bias, 26);
                        if (q < t) {
                            break;
                        }
                        out.append(digit(t + (q - t) % (36 - t)));
                        q = (q - t) / (36 - t);
                    }
                    out.append(digit(q));
                    bias = adapt(delta, done + 1, done == basic);
                    delta = 0;
                    done++;
                }
            }
            delta++;
            n++;
        }
        return out.toString();
    }

    private static char digit(int d) {
        return (char) (d < 26 ? 'a' + d : '0' + d - 26);
    }

    private static int adapt(int delta, int count, boolean first) {
        int d = first ? delta / 700 : delta / 2;
        d += d / count;
        int k = 0;
        while (d > 455) {
            d /= 35;
            k += 36;
        }
        return k + 36 * d / (d + 38);
    }
}
