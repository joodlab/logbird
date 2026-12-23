package logbird

import (
	"encoding/base64"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The detectors follow packages/sdk/src/redaction.ts, and a shared fixture checks that they agree. RE2 has no
// lookaround, so each pattern also matches the characters around the secret, and group 1 is the secret itself.
var (
	privateKeyMarker = regexp.MustCompile(`-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----`)
	urlPassword      = regexp.MustCompile(`(?:^|[^A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/?#<>"']*:([^\x00-\x20/?#<>"']+)@`)
	authScheme       = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])((?i:(?:proxy-)?authorization)["']?[ \t]*[:=][ \t]*(?:["'][ \t]*)?)?([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])[ \t]+`)
	authToken        = regexp.MustCompile(`^([A-Za-z0-9._~+/-]+)=*`)
	jsonWebToken     = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:$|[^A-Za-z0-9_.-]|\.(?:$|[^A-Za-z0-9_-]))`)
	apiKey           = regexp.MustCompile(`(?:^|[^A-Za-z0-9_-])((?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[opusr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?:$|[^A-Za-z0-9_])`)
	digitRun         = regexp.MustCompile(`[0-9]+`)
)

func (r *redactor) scan(text string) string {
	if !r.NoDetectors {
		text = redactPrivateKeys(text, r.Replacement)
		if strings.Contains(text, "://") {
			text = replaceGroup(text, urlPassword, r.Replacement)
		}
		text = redactAuthorization(text, r.Replacement)
		if strings.Contains(text, "eyJ") {
			text = replaceGroup(text, jsonWebToken, r.Replacement)
		}
		text = replaceGroup(text, apiKey, r.Replacement)
		text = redactCards(text)
	}
	for _, pattern := range r.Patterns {
		replacement := pattern.Replacement
		if replacement == "" {
			replacement = r.Replacement
		}
		text = pattern.Pattern.ReplaceAllStringFunc(text, func(match string) string {
			if match == "" {
				return match
			}
			return replacement
		})
	}
	return text
}

// replaceGroup replaces group 1 of every match. The next search starts at the last character of the secret, because the
// character after a secret can also be the one before the next.
func replaceGroup(text string, pattern *regexp.Regexp, replacement string) string {
	var out strings.Builder
	copied, from := 0, 0
	for {
		match := pattern.FindStringSubmatchIndex(text[from:])
		if match == nil {
			break
		}
		start, end := from+match[2], from+match[3]
		out.WriteString(text[copied:start])
		out.WriteString(replacement)
		copied, from = end, end-1
	}
	if copied == 0 {
		return text
	}
	return out.String() + text[copied:]
}

func redactPrivateKeys(text, replacement string) string {
	if !strings.Contains(text, "-----BEGIN ") {
		return text
	}
	var out strings.Builder
	copied, start, label := 0, 0, ""
	for _, marker := range privateKeyMarker.FindAllStringSubmatchIndex(text, -1) {
		name := text[marker[4]:marker[5]]
		if text[marker[2]:marker[3]] == "BEGIN" {
			start, label = marker[0], name
		} else if name == label {
			out.WriteString(text[copied:start])
			out.WriteString(replacement)
			copied, label = marker[1], ""
		}
	}
	return out.String() + text[copied:]
}

// redactAuthorization replaces a credential after its header name, and one without a header only when it looks like a
// credential: "Bearer" and "basic" are also ordinary words.
func redactAuthorization(text, replacement string) string {
	var out strings.Builder
	copied, from := 0, 0
	for {
		match := authScheme.FindStringSubmatchIndex(text[from:])
		if match == nil {
			break
		}
		first, start := from+match[4], from+match[1]
		header := match[2] >= 0
		if header {
			first = from + match[2]
		}
		basic := match[5]-match[4] == len("basic")
		from = start - 1 // The space before the credential can also be the one before the next scheme.
		if first < copied {
			continue
		}
		token := authToken.FindStringSubmatch(text[start:])
		if token == nil {
			continue
		}
		credential, unpadded := token[0], token[1]
		if !header && (basic && !isBasicCredential(credential) || !basic && (len(unpadded) < 20 || !strings.ContainsAny(unpadded, "0123456789._~+/-"))) {
			continue
		}
		out.WriteString(text[copied:start])
		out.WriteString(replacement)
		copied = start + len(credential)
	}
	return out.String() + text[copied:]
}

func isBasicCredential(token string) bool {
	decoded, err := base64.StdEncoding.DecodeString(token)
	return err == nil && slices.Contains(decoded, ':')
}

// redactCards keeps the last four digits of a card number. A candidate starts with a run of digits, and single spaces
// and hyphens may join it to the next run.
func redactCards(text string) string {
	var out strings.Builder
	copied := 0
	for _, run := range digitRun.FindAllStringIndex(text, -1) {
		start := run[0]
		before, _ := utf8.DecodeLastRuneInString(text[:start])
		if start < copied || run[1]-start > 19 || text[start] < '2' || text[start] > '6' ||
			start > 0 && (isWordRune(before) || strings.ContainsRune("+/#-", before)) {
			continue
		}
		digits, cardEnd := "", start
		for end := start; len(digits) < 19; {
			digits += text[end : end+1]
			end++
			if isDigitAt(text, end) {
				continue
			}
			joined := end < len(text) && (text[end] == ' ' || text[end] == '-') && isDigitAt(text, end+1)
			after, _ := utf8.DecodeRuneInString(text[end:])
			if len(digits) >= 13 && !(joined && text[end] == '-') && (end == len(text) || !isWordRune(after)) && isCardNumber(digits) {
				cardEnd = end
				if len(digits) == end-start {
					break
				}
			}
			if !joined {
				break
			}
			end++
		}
		if cardEnd == start {
			continue
		}
		card := text[start:cardEnd]
		out.WriteString(text[copied:start])
		out.WriteString("****" + lastDigits(card, 4))
		copied = cardEnd
	}
	return out.String() + text[copied:]
}

func isDigitAt(text string, index int) bool {
	return index < len(text) && text[index] >= '0' && text[index] <= '9'
}

func isWordRune(r rune) bool { return r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r) }

func lastDigits(card string, count int) string {
	digits := strings.NewReplacer(" ", "", "-", "").Replace(card)
	return digits[len(digits)-count:]
}

// isCardNumber checks the issuer's range and length, and the Luhn checksum.
func isCardNumber(digits string) bool {
	prefix := 0
	for _, digit := range digits[:4] {
		prefix = prefix*10 + int(digit-'0')
	}
	two, three, length := prefix/100, prefix/10, len(digits)
	var valid bool
	switch {
	case digits[0] == '4':
		valid = length == 16 || length == 19
	case two >= 51 && two <= 55, prefix >= 2221 && prefix <= 2720:
		valid = length == 16
	case two == 34, two == 37:
		valid = length == 15
	case two == 36:
		valid = length >= 14
	case three >= 300 && three <= 305, two == 38, two == 39:
		valid = length == 14 || length >= 16
	case prefix == 6011, three >= 644 && three <= 649, two == 65, prefix >= 3528 && prefix <= 3589, two == 62:
		valid = length >= 16
	}
	if !valid {
		return false
	}
	sum := 0
	for index := range digits {
		digit := int(digits[length-1-index] - '0')
		if index%2 == 1 {
			digit *= 2
		}
		sum += digit/10 + digit%10
	}
	return sum%10 == 0
}
