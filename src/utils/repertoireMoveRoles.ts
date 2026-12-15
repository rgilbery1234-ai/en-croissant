import type { Color } from "chessops";
import type { TreeNode } from "./treeReducer";

export const repertoireMoveRoles = ["primary", "alternative", "study"] as const;
export type RepertoireMoveRole = (typeof repertoireMoveRoles)[number];

export function exactNodeAtPath(root: TreeNode, path: number[]): TreeNode | undefined {
    let node: TreeNode | undefined = root;
    for (const index of path) node = node?.children[index];
    return node;
}

export function savedMoveAtPath(root: TreeNode, path: number[]) {
    const index = path.at(-1);
    if (index === undefined) return;
    const parent = exactNodeAtPath(root, path.slice(0, -1));
    const node = parent?.children[index];
    if (parent && node?.move && node.san) return { parent, node, index };
}

export function isRepertoireTurn(node: TreeNode, color: Color) {
    return node.fen.trim().split(/\s+/, 2)[1] === (color === "white" ? "w" : "b");
}

export function primaryMoveIndex(parent: TreeNode): number {
    const explicit = parent.children.findIndex((child) => child.trainingRole === "primary");
    if (explicit >= 0) return explicit;
    return parent.children[0] && !parent.children[0].trainingRole ? 0 : -1;
}

export function repertoireMoveRole(
    child: TreeNode,
    index: number,
    primary: number,
): RepertoireMoveRole {
    if (index === primary) return "primary";
    return child.trainingRole === "alternative" ? "alternative" : "study";
}

export function assignRepertoireMoveRole(
    root: TreeNode,
    path: number[],
    color: Color,
    role: RepertoireMoveRole,
) {
    const saved = savedMoveAtPath(root, path);
    if (!saved || !isRepertoireTurn(saved.parent, color)) return false;
    const { parent, node, index } = saved;
    if (role === "primary") {
        const former = primaryMoveIndex(parent);
        for (const [siblingIndex, sibling] of parent.children.entries()) {
            if (
                siblingIndex !== index &&
                (siblingIndex === former || sibling.trainingRole === "primary")
            ) {
                sibling.trainingRole = "study";
            }
        }
    } else if (node.trainingRole === role) {
        return false;
    }
    node.trainingRole = role;
    return true;
}

export function takeRepertoireMoveRole(comment: string) {
    let role: RepertoireMoveRole | undefined;
    const text = comment.replace(
        /\[%chessora_training\s+(primary|alternative|study)\]/g,
        (_tag, value: RepertoireMoveRole) => {
            role = value;
            return "";
        },
    );
    return { role, text };
}
