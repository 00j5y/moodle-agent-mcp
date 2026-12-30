/** What Moodle says about courses, whichever way it was asked. */
export interface Course {
  id: number;
  name: string;
  shortName: string;
  /** Hidden from students: this account can still open it. */
  isHidden: boolean;
  /** Instants in milliseconds. Null when Moodle does not tell them. */
  start: number | null;
  end: number | null;
}

export interface Section {
  number: number;
  name: string;
  summary: string;
  isHidden: boolean;
  /** Why it is not open to this account. Empty when it is. */
  restriction: string;
  /** The number of the section it is in, for a subsection. */
  parent: number | null;
  items: Item[];
  /** False when Moodle only gave its name: its items must be asked apart. */
  isLoaded: boolean;
}

/** What an item gives to read. */
export interface Files {
  files: MoodleFile[];
  /** Whether at least one is left out because of its name. */
  hasRefusedFile: boolean;
}

export interface Item {
  /** The number in the address of its page. */
  id: number;
  /** Moodle's own word: resource, page, folder, assign, quiz, forum... */
  type: string;
  name: string;
  isHidden: boolean;
  /** Whether this account can open it at the moment. */
  isOpen: boolean;
  restriction: string;
  /** What the course page itself shows about it. */
  text: string;
  dates: ItemDate[];
  /** Null when its page must be opened to know them. */
  files: MoodleFile[] | null;
  hasRefusedFile: boolean;
}

/** As Moodle writes it, or its label with an instant in milliseconds. */
export type ItemDate = string | { label: string; at: number };

/** A file that a teacher put in a course. */
export interface MoodleFile {
  /** With its folders, as the user sees it: "Week 1/plan.pdf". */
  name: string;
  /** After "pluginfile.php" in its address: the same with a key. */
  path: string;
  /** Some sites put the path in the query of the address. */
  isInQuery: boolean;
}

/** What is behind an item. */
export interface Opened extends Files {
  text: string;
  dates: ItemDate[];
}

/** Why Moodle's answer is not a document to read. */
export type FileRefusal = "tooBig" | "external" | "redirected";

/** The types of items that can be read. Nothing else is ever opened. */
export const READABLE = ["resource", "page", "folder", "assign", "label"];

/** The session or the key: both give the same answers. */
export interface Way {
  courses(): Promise<Course[]>;
  /** With `section`, only this one has to be loaded. */
  content(course: number, section?: number): Promise<Section[]>;
  open(course: number, item: Item): Promise<Opened>;
  download(file: MoodleFile): Promise<Buffer | FileRefusal>;
}
