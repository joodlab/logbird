using System;
using System.Collections.Generic;
using System.Linq;

namespace Logbird.Internal;

internal sealed class PathPattern(string[] segments)
{
    public static PathPattern[]? Compile(IReadOnlyCollection<string>? patterns)
        => patterns?.Where(p => !string.IsNullOrEmpty(p)).Select(p => new PathPattern(p.Split('.'))).ToArray();

    // Carry the reachable pattern positions through the path. "**" may advance without consuming a segment.
    public bool Matches(List<string> path, bool allowPrefix)
    {
        var current = new bool[segments.Length + 1];
        var next = new bool[current.Length];
        current[0] = true;
        for (var depth = 0; ; depth++)
        {
            for (var i = 0; i < segments.Length; i++)
            {
                if (current[i] && segments[i] == "**")
                {
                    current[i + 1] = true;
                }
            }

            if (current[segments.Length])
            {
                return true;
            }

            if (depth == path.Count)
            {
                return allowPrefix && current.Any(static state => state);
            }

            Array.Clear(next, 0, next.Length);
            for (var i = 0; i < segments.Length; i++)
            {
                if (current[i])
                {
                    if (segments[i] == "**")
                    {
                        next[i] = true;
                    }
                    else if (MatchSegment(segments[i], path[depth]))
                    {
                        next[i + 1] = true;
                    }
                }
            }

            (current, next) = (next, current);
        }
    }

    // Match a segment with a single-character wildcard syntax, remembering the last '*' if the suffix needs a retry.
    private static bool MatchSegment(string pattern, string value)
    {
        var p = 0;
        var v = 0;
        var star = -1;
        var retry = 0;
        while (v < value.Length)
        {
            if (p < pattern.Length && pattern[p] == '*')
            {
                star = p++;
                retry = v;
            }
            else if (p < pattern.Length && pattern[p] == value[v])
            {
                p++;
                v++;
            }
            else if (star >= 0)
            {
                p = star + 1;
                v = ++retry;
            }
            else
            {
                return false;
            }
        }

        while (p < pattern.Length && pattern[p] == '*')
        {
            p++;
        }

        return p == pattern.Length;
    }
}
