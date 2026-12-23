import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens";
import { isUserLocallySuspended } from "../repository/doctor-profiles.repo";

/** Doctor state for `care-worker`: database only, so it is built with `new` and needs none of the API's collaborators. */
@injectable()
export class DoctorStatusReader {
    constructor(@inject(TOKENS.Db) private readonly db: Knex) {}

    isLocallySuspended(userId: number, conn: Knex = this.db): Promise<boolean> {
        return isUserLocallySuspended(userId, conn);
    }
}
