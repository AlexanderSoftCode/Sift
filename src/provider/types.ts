import { z } from "zod";

export const ToolCall = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  })

})
const System = z.object({ role: z.literal("system"), content: z.string(),})
const User = z.object({ role: z.literal("user"), content: z.string(),});
const Assistant = z.object({ role: z.literal("assistant"), content: z.string().nullable(), tool_calls: z.array(ToolCall).optional()})
const ToolResult = z.object({ role: z.literal("tool"), content: z.string(), tool_call_id: z.string(),})

export const Message = z.discriminatedUnion("role", [System, User, Assistant, ToolResult]);
export type Message = z.infer<typeof Message>
