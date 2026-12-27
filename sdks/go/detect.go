package logbird

import (
	"encoding/base64"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The detectors follow packages/sdk/src/redaction.ts, and a shared fixture checks that they agree. RE2 has no
// lookaround, so a pattern also matches the character before its secret, which always exists because scan puts a line
// feed in front of the text, and what must follow it. Group 1 is the secret itself.
var (
	privateKeyMarker = regexp.MustCompile(`-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----`)
	urlPassword      = regexp.MustCompile(`[^A-Za-z0-9+.-][A-Za-z][A-Za-z0-9+.-]*://[^\x00-\x20:/?#<>"']*:([^\x00-\x20/?#<>"']+)@`)
	authScheme       = regexp.MustCompile(`[^A-Za-z0-9_-]((?i:(?:proxy-)?authorization)["']?[ \t]*[:=][ \t]*(?:["'][ \t]*)?)?([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])[ \t]+`)
	authToken        = regexp.MustCompile(`^([A-Za-z0-9._~+/-]+)=*`)
	jsonWebToken     = regexp.MustCompile(`[^A-Za-z0-9_-](eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:$|[^A-Za-z0-9_.-]|\.(?:$|[^A-Za-z0-9_-]))`)
	apiKey           = regexp.MustCompile(`[^A-Za-z0-9_-]((?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[opusr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?:$|[^A-Za-z0-9_])`)
	digitRun         = regexp.MustCompile(`[0-9]+`)
	email            = regexp.MustCompile(`[^A-Za-z0-9._%+-]([A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}[A-Za-z]{2,63})(?:$|[^A-Za-z0-9_.-]|\.(?:$|[^A-Za-z0-9]))`)
	phone            = regexp.MustCompile(`[^A-Za-z0-9_+](\+[1-9](?:[ -]?[0-9]){7,}[A-Za-z_]?)`)
	iban             = regexp.MustCompile(`[^A-Za-z0-9_]([A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4}))(?:$|[^A-Za-z0-9_])`)
	ipv4             = regexp.MustCompile(`[^A-Za-z0-9_.]((?:` + octet + `\.){3}` + octet + `)(?:$|[^A-Za-z0-9_.]|\.(?:$|[^0-9]))`)
)

const octet = `(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])`

// ibanLengths holds the national lengths of the SWIFT IBAN Registry, release 103 (September 2026).
var ibanLengths = func() map[string]int {
	lengths := map[string]int{}
	for _, entry := range strings.Fields(`
		AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24
		DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27
		GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20
		LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24
		PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25
		SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30`) {
		lengths[entry[:2]], _ = strconv.Atoi(entry[2:])
	}
	return lengths
}()

func (r *redactor) scan(text string) string {
	masked := func(string) string { return r.replacement }
	if r.detectors != 0 {
		text = "\n" + text
		for _, detector := range []struct {
			name   Detectors
			redact func(string) string
		}{
			{DetectPrivateKey, func(text string) string { return redactPrivateKeys(text, r.replacement) }},
			{DetectURLCredentials, func(text string) string { return replaceSecrets(text, urlPassword, masked) }},
			{DetectAuthorization, func(text string) string { return redactAuthorization(text, r.replacement) }},
			{DetectJWT, func(text string) string { return replaceSecrets(text, jsonWebToken, masked) }},
			{DetectAPIKey, func(text string) string { return replaceSecrets(text, apiKey, masked) }},
			{DetectPaymentCard, redactCards},
			{DetectEmail, func(text string) string { return replaceSecrets(text, email, maskEmail) }},
			{DetectPhone, func(text string) string { return replaceSecrets(text, phone, maskPhone) }},
			{DetectIBAN, func(text string) string { return replaceSecrets(text, iban, maskIBAN) }},
			{DetectIPv4, func(text string) string { return replaceSecrets(text, ipv4, maskIPv4) }},
		} {
			if r.detectors&detector.name != 0 {
				text = detector.redact(text)
			}
		}
		text = text[1:]
	}
	for _, pattern := range r.Patterns {
		replacement := r.replacement
		if pattern.Replacement != nil {
			replacement = *pattern.Replacement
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

// replaceSecrets replaces group 1 of every match with its mask. The next search starts at the last character of the
// secret, because the character after a secret can also be the one before the next.
func replaceSecrets(text string, pattern *regexp.Regexp, mask func(string) string) string {
	var out strings.Builder
	copied, from := 0, 0
	for {
		match := pattern.FindStringSubmatchIndex(text[from:])
		if match == nil {
			break
		}
		start, end := from+match[2], from+match[3]
		out.WriteString(text[copied:start])
		out.WriteString(mask(text[start:end]))
		copied, from = end, end-1
	}
	if copied == 0 {
		return text
	}
	return out.String() + text[copied:]
}

func maskEmail(address string) string {
	return address[:1] + "***@***" + address[strings.LastIndexByte(address, '.'):]
}

// maskPhone also gets a letter that follows the digits, which are then not a phone number.
func maskPhone(number string) string {
	if digits := separators.Replace(number[1:]); len(digits) <= 15 && isDigitAt(number, len(number)-1) {
		return "+****" + digits[len(digits)-4:]
	}
	return number
}

func maskIPv4(address string) string {
	return "***.***.***" + address[strings.LastIndexByte(address, '.'):]
}

// maskIBAN checks the country, its length and the checksum. Text after a grouped number is not part of it.
func maskIBAN(candidate string) string {
	length := ibanLengths[strings.ToUpper(candidate[:2])]
	end := length
	if candidate[4] == ' ' {
		end += (length - 1) / 4
	}
	if length == 0 || len(candidate) < end || len(candidate) > end && (candidate[4] != ' ' || candidate[end] != ' ') {
		return candidate
	}
	compact := strings.ToUpper(strings.ReplaceAll(candidate[:end], " ", ""))
	if len(compact) != length {
		return candidate
	}
	remainder := 0
	for _, char := range compact[4:] + compact[:4] {
		if char >= 'A' {
			remainder = (remainder*100 + int(char-'A') + 10) % 97
		} else {
			remainder = (remainder*10 + int(char-'0')) % 97
		}
	}
	if remainder != 1 {
		return candidate
	}
	kept := strings.ReplaceAll(candidate[:end], " ", "")
	return "****" + kept[length-4:] + candidate[end:]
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
			isWordRune(before) || strings.ContainsRune("+/#-", before) {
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
		card := separators.Replace(text[start:cardEnd])
		out.WriteString(text[copied:start])
		out.WriteString("****" + card[len(card)-4:])
		copied = cardEnd
	}
	return out.String() + text[copied:]
}

func isDigitAt(text string, index int) bool {
	return index < len(text) && text[index] >= '0' && text[index] <= '9'
}

func isWordRune(r rune) bool { return r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r) }

// separators may group the digits of a card or phone number.
var separators = strings.NewReplacer(" ", "", "-", "")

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
