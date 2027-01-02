export const academySections = {
  programs: [
    { slug: "classes-6-10", title: "Classes 6–10", description: "Build foundations in mathematics and science.", topics: ["Concept development", "School syllabus practice", "Revision and assessment"] },
    { slug: "classes-11-12", title: "Classes 11–12", description: "Develop subject understanding and examination readiness.", topics: ["Conceptual learning", "Numerical practice", "Board-style questions"] },
    { slug: "cbse-boards", title: "CBSE Board Preparation", description: "Prepare systematically for board examinations.", topics: ["Syllabus revision", "Previous-year question practice", "Sample paper practice"] },
  ],
  exams: [
    { slug: "jee", title: "JEE Preparation", description: "Engineering entrance preparation pathway.", topics: ["Physics", "Chemistry", "Mathematics"] },
    { slug: "neet", title: "NEET Preparation", description: "Medical entrance preparation pathway.", topics: ["Physics", "Chemistry", "Biology"] },
    { slug: "cuet", title: "CUET Preparation", description: "Undergraduate entrance preparation pathway.", topics: ["Domain subjects", "Language preparation", "General aptitude where applicable"] },
    { slug: "nda", title: "NDA Preparation", description: "Written entrance examination preparation pathway.", topics: ["Mathematics", "English", "General ability"] },
    { slug: "ca-foundation", title: "CA Foundation Preparation", description: "Foundation-level commerce examination preparation pathway.", topics: ["Accounting", "Business laws", "Quantitative aptitude", "Business economics"] },
  ],
  branches: [
    { slug: "nandgram", title: "Nandgram", description: "Being Brilliant Academy, Nandgram, Ghaziabad.", topics: ["Admission counselling", "Batch availability enquiries"] },
    { slug: "rajnagar-extension", title: "Rajnagar Extension", description: "Being Brilliant Academy, Rajnagar Extension, Ghaziabad.", topics: ["Admission counselling", "Batch availability enquiries"] },
    { slug: "shastri-nagar", title: "Shastri Nagar", description: "Being Brilliant Academy, Shastri Nagar, Ghaziabad.", topics: ["Admission counselling", "Batch availability enquiries"] },
  ],
} as const;

export type AcademySection = keyof typeof academySections;
export function isAcademySection(value: string): value is AcademySection {
  return Object.prototype.hasOwnProperty.call(academySections, value);
}
export function academyPreviewAllowed(host: string, enabled: string | undefined) {
  return enabled === "true" && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
}
