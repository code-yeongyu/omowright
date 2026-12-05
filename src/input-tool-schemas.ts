const string = { type: "string" };
const boolean = { type: "boolean" };
const number = { type: "number" };
const positiveInteger = { type: "integer", minimum: 1 };
const textMatch = { ...string, description: "Text to match. A live RegExp can be supplied in the JS kernel." };
const exact = { type: "object", properties: { exact: boolean } };
const delay = { type: "number", minimum: 0, description: "Milliseconds." };
const keyOptions = { type: "object", properties: { delay } };
const point = { x: number, y: number };
const button = { type: "string", description: "Mouse button name; defaults to left." };
const clickCount = positiveInteger;
const steps = positiveInteger;
const secret = {
  type: "object",
  properties: {
    ref: { type: "string", minLength: 1, description: "An opaque secret reference, never its value." },
    boxes: {
      type: "string",
      minLength: 1,
      description: "Optional CSS selector matching all one-character boxes of a split code field in DOM order.",
    },
  },
  required: ["ref"],
};

function tool(name: string, description: string, properties: Record<string, object>, required: string[] = []) {
  return { name, description, parameters: { type: "object", properties, required } };
}

export const inputToolSchemas = [
  tool(
    "page.getByRole",
    "Locate by accessible role and optional name or state. Returns a live locator in the kernel.",
    {
      role: string,
      options: {
        type: "object",
        properties: {
          name: textMatch,
          exact: boolean,
          checked: boolean,
          disabled: boolean,
          expanded: boolean,
          includeHidden: boolean,
          level: positiveInteger,
          pressed: boolean,
          selected: boolean,
        },
      },
    },
    ["role"],
  ),
  ...(
    [
      ["page.getByText", "visible text"],
      ["page.getByLabel", "label"],
      ["page.getByPlaceholder", "placeholder"],
      ["page.getByAltText", "alternate text"],
      ["page.getByTitle", "title"],
    ] as const
  ).map(([name, attribute]) =>
    tool(name, `Return a live locator matching ${attribute}.`, { text: textMatch, options: exact }, ["text"]),
  ),
  tool("page.getByTestId", "Locate by the configured test ID attribute.", { testId: textMatch }, ["testId"]),
  tool(
    "page.setViewportSize",
    "Set viewport dimensions in CSS pixels.",
    {
      size: {
        type: "object",
        properties: { width: positiveInteger, height: positiveInteger },
        required: ["width", "height"],
      },
    },
    ["size"],
  ),
  tool(
    "page.fillSecret",
    "Fill a field by reference through the host resolver. Returns a success receipt or a refusal code, never the secret.",
    { selector: string, options: secret },
    ["selector", "options"],
  ),
  tool(
    "locator.fillSecret",
    "Fill this locator by reference through the host resolver and seal the field before entering its value.",
    { options: secret },
    ["options"],
  ),
  tool("page.keyboard.press", "Press a key or key combination.", { key: string, options: keyOptions }, ["key"]),
  tool("page.keyboard.type", "Type text in the focused field.", { text: string, options: keyOptions }, ["text"]),
  tool(
    "page.keyboard.insertText",
    "Insert text at the current focus without individual key presses.",
    { text: string },
    ["text"],
  ),
  tool("page.keyboard.down", "Hold a key down.", { key: string }, ["key"]),
  tool("page.keyboard.up", "Release a held key.", { key: string }, ["key"]),
  tool(
    "page.mouse.move",
    "Move the pointer to viewport coordinates.",
    { ...point, options: { type: "object", properties: { steps } } },
    ["x", "y"],
  ),
  tool(
    "page.mouse.click",
    "Click at viewport coordinates.",
    { ...point, options: { type: "object", properties: { button, clickCount, delay, steps } } },
    ["x", "y"],
  ),
  tool(
    "page.mouse.dblclick",
    "Double-click at viewport coordinates.",
    { ...point, options: { type: "object", properties: { button, delay, steps } } },
    ["x", "y"],
  ),
  tool("page.mouse.down", "Press a mouse button at the current position.", {
    options: { type: "object", properties: { button, clickCount } },
  }),
  tool("page.mouse.up", "Release a mouse button at the current position.", {
    options: { type: "object", properties: { button, clickCount } },
  }),
  tool("page.mouse.wheel", "Scroll at the current pointer position.", { deltaX: number, deltaY: number }, [
    "deltaX",
    "deltaY",
  ]),
];
