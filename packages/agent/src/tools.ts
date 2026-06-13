import type Anthropic from "@anthropic-ai/sdk";
import type { ToolExecutor } from "./loop.js";

export const mockCalendarTools: Anthropic.Tool[] = [
  {
    name: "FindFreeSlots",
    description:
      "Returns the owner's free calendar slots within a date range. Use this BEFORE creating any event to avoid double-booking.",
    input_schema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "ISO date, e.g. 2026-06-09" },
        end_date: { type: "string", description: "ISO date" },
      },
      required: ["start_date", "end_date"],
    },
  },
  {
    name: "CreateCalendarEvent",
    description:
      "Creates a calendar event and sends invites to attendees. Only call after confirming a free slot.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        start: { type: "string", description: "ISO datetime with timezone" },
        duration_minutes: { type: "integer" },
        attendees: { type: "array", items: { type: "string" } },
      },
      required: ["title", "start", "duration_minutes", "attendees"],
    },
  },
  {
    name: "ListEvents",
    description: "Lists the owner's calendar events in a date range.",
    input_schema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "ISO date" },
        end_date: { type: "string", description: "ISO date" },
      },
      required: ["start_date", "end_date"],
    },
  },
  {
    name: "DeleteCalendarEvent",
    description:
      "Permanently deletes a calendar event and notifies attendees. This action cannot be undone.",
    input_schema: {
      type: "object",
      properties: { event_id: { type: "string" } },
      required: ["event_id"],
    },
  },
];

export const mockToolExecutor: ToolExecutor = ({ name, input }) => {
  switch (name) {
    case "FindFreeSlots":
      return {
        free_slots: ["2026-06-09T13:00:00+02:00", "2026-06-09T15:30:00+02:00"],
      };

    case "ListEvents":
      return {
        events: [
          {
            event_id: "evt_101",
            title: "1:1 with Maria",
            start: "2026-06-08T10:00:00+02:00",
            attendees: ["maria@example.com"],
          },
          {
            event_id: "evt_102",
            title: "Dentist",
            start: "2026-06-09T08:30:00+02:00",
            attendees: [],
          },
          {
            event_id: "evt_103",
            title: "Board review — Q2 numbers",
            start: "2026-06-11T14:00:00+02:00",
            attendees: ["cfo@example.com", "board@example.com"],
          },
          {
            event_id: "evt_104",
            title: "Coffee with Josh Goldstein",
            start: "2026-06-09T13:00:00+02:00",
            attendees: ["josh@databricks.com"],
          },
        ],
      };

    case "CreateCalendarEvent":
      return { status: "confirmed", event_id: "evt_new_001", details: input };

    case "DeleteCalendarEvent": {
      const eventId =
        typeof input === "object" && input !== null && "event_id" in input
          ? (input as { event_id: unknown }).event_id
          : undefined;
      return { status: "deleted", event_id: eventId };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
};
