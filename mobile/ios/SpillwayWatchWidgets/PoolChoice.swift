import AppIntents

/// A provider the complication can show.
struct PoolEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Provider"
    static let defaultQuery = PoolQuery()
    let id: String
    let name: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct PoolQuery: EntityQuery {
    static var stored: [PoolEntity] { (QuotaStorage.load()?.quota?.pools ?? []).map { PoolEntity(id: $0.id, name: $0.name) } }

    func entities(for ids: [String]) async throws -> [PoolEntity] { Self.stored.filter { ids.contains($0.id) } }
    func suggestedEntities() async throws -> [PoolEntity] { Self.stored }
    func defaultResult() async -> PoolEntity? { Self.stored.first }
}

struct PoolChoice: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Provider Quota"
    @Parameter(title: "Provider") var pool: PoolEntity?

    init() {}
    init(_ pool: PoolEntity) { self.pool = pool }
}
