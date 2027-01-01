import { typed } from "../../lib/typed.ts";

/** The two copies a blue/green app alternates between. */
export type Color = "blue" | "green";

export const colors = typed<readonly Color[]>(["blue", "green"]);

/** A copy's compose project: no app can be called that, an app's name has no underscore. */
export const copyProject = (app: string, color: Color) => `${app}_${color}`;

/** Every compose project an app's containers may be in: its own, and its copies'. */
export const appProjects = (app: string) => Object.freeze([app, ...colors.map((color) => copyProject(app, color))]);
