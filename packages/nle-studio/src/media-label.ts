export function mediaFileLabel({ name, fileExtension }: { readonly name: string; readonly fileExtension?: string }): string {
  return fileExtension === undefined || name.toLowerCase().endsWith(fileExtension.toLowerCase())
    ? name : name + fileExtension;
}
