import { CitizenDetailView } from "@/components/views/citizens";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <CitizenDetailView id={id} />;
}
