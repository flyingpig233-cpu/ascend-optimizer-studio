const utc = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "UTC",
});

export function UtcTime({ value }: { value: string }) {
  return (
    <time className="mono ops-time" dateTime={value} title={value}>
      {utc.format(new Date(value))}
    </time>
  );
}
