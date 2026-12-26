/**
 * The frame around one blog post (components/marketing/blog-article.tsx): the byline's update note. The
 * post's own words are its entry in lib/publications.ts. No imports, so the article stays router-free.
 */
export const blogPost = {
  /** Before the modified date, after the publication date: "(updated <date>)". */
  updated: { before: '(updated ', after: ')' },
} as const;
