export interface DropdownOption { value: string; text: string; disabled?: boolean }
export declare function chooseOption(options: DropdownOption[], kind: 'month' | 'year' | 'text', wanted: string | number):
  { value: string; error?: undefined } | { error: 'none' | 'ambiguous'; value?: undefined };
export interface DropdownWrite { kind?: 'month' | 'year' | 'text'; wanted?: string | number; label: string }
export declare function dropdownValue(options: DropdownOption[], write: DropdownWrite): string;
