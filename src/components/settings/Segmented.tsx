/** A row of mutually exclusive choices. */
export default function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { id: T; name: string }[];
  onChange: (id: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-0.5 rounded-lg bg-hover p-0.5">
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.id)}
            className={`rounded-md px-2.5 py-1 text-[12px] transition-colors ${
              on ? "bg-panel font-semibold text-ink shadow-sm" : "font-medium text-ink-2 hover:text-ink"
            }`}
          >
            {o.name}
          </button>
        );
      })}
    </div>
  );
}
