/** Bun 的文本导入（`import … with { type: "text" }`）：用于内嵌 SYSTEM 默认模板等文本资源。 */
declare module "*.md" {
  const content: string;
  export default content;
}
