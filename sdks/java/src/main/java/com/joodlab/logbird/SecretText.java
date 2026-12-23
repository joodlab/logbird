package com.joodlab.logbird;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Finds secrets inside text. The patterns and their order match packages/sdk/src/redaction.ts, and RedactionTest runs
 * the fixture that SDK shares. Change them together.
 */
final class SecretText {
    /** Longer text is not scanned, which bounds the work per event. The other SDKs have the same limit. */
    private static final int MAX_LENGTH = 65_536;

    private static final Pattern PEM_MARKER = Pattern.compile("-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----");
    private static final Pattern URL_CREDENTIALS = Pattern.compile(
            "(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^\\x00-\\x20:/?#<>\"']*:)[^\\x00-\\x20/?#<>\"']+@");
    private static final Pattern AUTHORIZATION = Pattern.compile(
            "(?<![A-Za-z0-9_-])((?:proxy-)?authorization[\"']?[ \\t]*[:=][ \\t]*(?:[\"'][ \\t]*)?)?(bearer|basic)[ \\t]+",
            Pattern.CASE_INSENSITIVE);
    private static final Pattern TOKEN68 = Pattern.compile("([A-Za-z0-9._~+/-]+)=*");
    private static final Pattern TOKEN_MARKER = Pattern.compile("[0-9._~+/-]");
    private static final Pattern BASE64 = Pattern.compile("[A-Za-z0-9+/]+={0,2}");
    private static final Pattern JWT = Pattern.compile(
            "(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])");
    private static final Pattern API_KEY = Pattern.compile("(?<![A-Za-z0-9_-])(?:"
            + "(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})"
            + "|gh[opusr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}"
            + "|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}"
            + "|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}"
            + ")(?![A-Za-z0-9_])");
    private static final Pattern DIGITS = Pattern.compile("[0-9]+");
    // Not $, which in Java also matches before a final line break.
    private static final Pattern CARD_PREFIX = Pattern.compile("[\\p{L}\\p{N}+_/#-]\\z");
    private static final Pattern CARD_SUFFIX = Pattern.compile("^[\\p{L}\\p{N}_]");

    private SecretText() {}

    static String redact(String text) {
        if (text.length() > MAX_LENGTH) return text;
        String result = redactPrivateKeys(text);
        result = URL_CREDENTIALS.matcher(result).replaceAll("$1" + Matcher.quoteReplacement(Redaction.REPLACEMENT) + "@");
        result = redactAuthorization(result);
        result = JWT.matcher(result).replaceAll(Redaction.REPLACEMENT);
        result = API_KEY.matcher(result).replaceAll(Redaction.REPLACEMENT);
        return redactCards(result);
    }

    private static String redactPrivateKeys(String text) {
        StringBuilder result = new StringBuilder();
        int copied = 0;
        int start = 0;
        String label = null;
        Matcher marker = PEM_MARKER.matcher(text);
        while (marker.find()) {
            if (marker.group(1).equals("BEGIN")) {
                start = marker.start();
                label = marker.group(2);
            } else if (marker.group(2).equals(label)) {
                result.append(text, copied, start).append(Redaction.REPLACEMENT);
                copied = marker.end();
                label = null;
            }
        }
        return result.append(text, copied, text.length()).toString();
    }

    private static String redactAuthorization(String text) {
        StringBuilder result = new StringBuilder();
        int copied = 0;
        Matcher scheme = AUTHORIZATION.matcher(text);
        Matcher token = TOKEN68.matcher(text);
        while (scheme.find()) {
            if (scheme.start() < copied || !token.region(scheme.end(), text.length()).lookingAt()) continue;
            boolean credential = scheme.group(1) != null
                    || (scheme.group(2).equalsIgnoreCase("basic")
                            ? isBasicCredential(token.group())
                            : token.group(1).length() >= 20 && TOKEN_MARKER.matcher(token.group(1)).find());
            if (!credential) continue;
            result.append(text, copied, scheme.end()).append(Redaction.REPLACEMENT);
            copied = token.end();
        }
        return result.append(text, copied, text.length()).toString();
    }

    private static boolean isBasicCredential(String token) {
        return token.length() % 4 == 0
                && BASE64.matcher(token).matches()
                && new String(Base64.getDecoder().decode(token), StandardCharsets.ISO_8859_1).contains(":");
    }

    /** Keeps the last four digits. Starts only where a run of digits starts; a space or hyphen may join groups. */
    private static String redactCards(String text) {
        StringBuilder result = new StringBuilder();
        int copied = 0;
        Matcher run = DIGITS.matcher(text);
        while (run.find()) {
            int start = run.start();
            char first = text.charAt(start);
            if (start < copied || run.end() - start > 19 || first < '2' || first > '6'
                    || CARD_PREFIX.matcher(text.substring(Math.max(0, start - 2), start)).find()) continue;
            int end = cardEnd(text, start);
            if (end == start) continue;
            result.append(text, copied, start).append("****").append(lastFour(text, end));
            copied = end;
        }
        return result.append(text, copied, text.length()).toString();
    }

    private static String lastFour(String text, int end) {
        String digits = text.substring(0, end).substring(Math.max(0, end - 8)).replaceAll("[^0-9]", "");
        return digits.substring(digits.length() - 4);
    }

    /** Where the longest valid card number from {@code start} ends, or {@code start} when there is none. */
    private static int cardEnd(String text, int start) {
        StringBuilder digits = new StringBuilder();
        int cardEnd = start;
        int index = start;
        while (digits.length() < 19) {
            digits.append(text.charAt(index));
            int end = index + 1;
            index = end;
            if (isDigit(text, end)) continue;
            char next = end < text.length() ? text.charAt(end) : '\0';
            boolean anotherGroup = (next == ' ' || next == '-') && isDigit(text, end + 1);
            if (digits.length() >= 13
                    && !(anotherGroup && next == '-')
                    && !CARD_SUFFIX.matcher(text.substring(end, Math.min(text.length(), end + 2))).find()
                    && issuerAccepts(digits.toString())
                    && passesLuhn(digits)) {
                cardEnd = end;
                if (digits.length() == end - start) break;
            }
            if (!anotherGroup) break;
            index = end + 1;
        }
        return cardEnd;
    }

    private static boolean issuerAccepts(String digits) {
        int length = digits.length();
        int four = Integer.parseInt(digits.substring(0, 4));
        int three = four / 10;
        int two = four / 100;
        if (two / 10 == 4) return length == 16 || length == 19;
        if (two >= 51 && two <= 55 || four >= 2221 && four <= 2720) return length == 16;
        if (two == 34 || two == 37) return length == 15;
        if (two == 36) return length >= 14;
        if (three >= 300 && three <= 305 || two == 38 || two == 39) return length == 14 || length >= 16;
        return length >= 16
                && (four == 6011 || three >= 644 && three <= 649 || two == 65 || four >= 3528 && four <= 3589 || two == 62);
    }

    private static boolean passesLuhn(CharSequence digits) {
        int sum = 0;
        for (int i = 0; i < digits.length(); i++) {
            int digit = digits.charAt(digits.length() - 1 - i) - '0';
            int weighted = i % 2 == 1 ? digit * 2 : digit;
            sum += weighted > 9 ? weighted - 9 : weighted;
        }
        return sum % 10 == 0;
    }

    private static boolean isDigit(String text, int index) {
        return index < text.length() && text.charAt(index) >= '0' && text.charAt(index) <= '9';
    }
}
