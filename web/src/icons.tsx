const PATHS = {
  plus: "M12 4v16M4 12h16",
  find: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  folder: "M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2Z",
  inbox: "M3 14l4-10h10l4 10v6H3ZM3 14h5l2 3h4l2-3h5",
  panel: "M3 4h18v16H3ZM9 4v16",
  book: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
  close: "M5 5l14 14M19 5L5 19",
  chevron: "M9 5l7 7-7 7",
  left: "M15 5l-7 7 7 7",
  copy: "M9 9h11v11H9ZM5 15H4V4h11v1",
  edit: "M4 20l1-4L16 5l3 3L8 19ZM14 7l3 3",
  retry: "M20 12a8 8 0 1 1-2.500-5.800M20 3v5h-5",
  reply: "M9 6l-5 5 5 5M4 11h10a6 6 0 0 1 6 6v1",
  image: "M4 5h16v14H4ZM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  dots: "M5 12h.01M12 12h.01M19 12h.01",
  up: "M12 20V5M5 12l7-7 7 7",
  down: "M12 4v15M5 12l7 7 7-7",
  clip: "M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.700 4.700l-8.400 8.400a1.700 1.700 0 0 1-2.400-2.400L14.500 7",
  stop: "M7 7h10v10H7Z",
  play: "M8 5l11 7-11 7Z",
  pause: "M8 5v14M16 5v14",
  pass: "M5 13l4 4L19 7",
  fail: "M6 6l12 12M18 6L6 18",
  untested: "M9 9a3 3 0 1 1 4.500 2.600c-1 .6-1.500 1.200-1.500 2.400M12 18h.01",
  na: "M6 12h12",
  pin: "M9 3h6l-1 7 4 4H6l4-4ZM12 14v7",
  bell: "M6 17V11a6 6 0 0 1 12 0v6l2 2H4ZM10 21h4",
  box: "M12 3l8 4.500v9L12 21l-8-4.500v-9ZM4 7.500l8 4.500 8-4.500M12 12v9",
};
export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>
);
